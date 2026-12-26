import fs from "node:fs";
import path from "node:path";
import {
  auditExternalServices,
  computeContractHash,
  DEFAULT_MANIFEST_PATH,
  type EmulatorEntry,
  loadManifest,
  resolveManifestStatus,
  saveManifest,
  upsertManifestEntry,
} from "./registry.ts";
import { tryParseJsonHeuristic } from "./server.ts";
import {
  listEmulatorProcesses,
  startEmulators,
  stopEmulators,
} from "./runtime.ts";
import {
  captureExchange,
  type CapturedExchange,
  type ParityVerificationResult,
  redactStringSecrets,
  saveCapture,
  validateCapturedExchange,
  verifyEmulatorParity,
} from "./verify.ts";

/** Injectable I/O hooks for testing {@link runEmulateCommand} cleanly. */
export interface EmulateCliIo {
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly fetchImpl?: typeof fetch;
}

export const EMULATE_USAGE = `usage: vibestack emulate <command> [options]

Manage, audit, capture, and verify stateful external-service emulators.

Commands:
  audit [--manifest <path>] [--json]
      Scan src/ for external URLs, *_API_KEY/*_BASE_URL env vars, and external SDK imports;
      cross-reference against emulators/manifest.json.

  status [--strict-verified] [--manifest <path>] [--json]
      Show emulator verification status (verified, unverified, stale).
      Exits 0 by default (warnings on unverified/stale); exits 1 with --strict-verified.

  capture --service <name> --url <url> [--method GET] [--header K:V]... [--body JSON] [--out <file>] [--json]
      Perform an opt-in live HTTP request, strictly redact all secrets, and write a contract capture.

  verify --service <name> --capture <file|dir> --emulator-url <url> [--path <path>] [--method <m>] [--header K:V]... [--body JSON] [--allow-extra-keys] [--manifest <path>] [--json]
      Compare a local emulator response against one or a directory of redacted real-API captures; stamps verified + contractHash on pass.

  start [service] [--service <name>] [--manifest <path>] [--timeout <ms>] [--json]
      Start one registered emulator (or all emulators with startCommand) and wait for readiness; tracked under .spec-cache/emulate/.

  stop [service] [--service <name>] [--timeout <ms>] [--json]
      Stop one running emulator (or all tracked emulators) cleanly.

  ps [service] [--service <name>] [--json]
      List running emulators tracked under .spec-cache/emulate/ and prune stale PID files.`;

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

interface ParsedFlags {
  readonly positionals: string[];
  readonly booleans: Set<string>;
  readonly values: Map<string, string[]>;
}

const VALUE_FLAGS = new Set([
  "service",
  "url",
  "method",
  "header",
  "body",
  "out",
  "capture",
  "emulator-url",
  "path",
  "manifest",
  "ignore-key",
  "timeout",
]);

const BOOLEAN_FLAGS = new Set([
  "json",
  "strict-verified",
  "allow-extra-keys",
  "help",
]);

function parseFlags(args: readonly string[]): ParsedFlags {
  const positionals: string[] = [];
  const booleans = new Set<string>();
  const values = new Map<string, string[]>();

  const pushValue = (key: string, val: string): void => {
    const list = values.get(key) ?? [];
    list.push(val);
    values.set(key, list);
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const stripped = arg.slice(2);
      const eq = stripped.indexOf("=");
      if (eq >= 0) {
        const key = stripped.slice(0, eq);
        const val = stripped.slice(eq + 1);
        if (!VALUE_FLAGS.has(key)) {
          throw new CliUsageError(`unknown option: --${key}`);
        }
        pushValue(key, val);
      } else if (VALUE_FLAGS.has(stripped)) {
        const next = args[i + 1];
        if (next === undefined) throw new CliUsageError(`--${stripped} requires a value`);
        pushValue(stripped, next);
        i += 1;
      } else if (BOOLEAN_FLAGS.has(stripped)) {
        booleans.add(stripped);
      } else {
        throw new CliUsageError(`unknown option: --${stripped}`);
      }
      continue;
    }
    if (arg === "-h") {
      booleans.add("help");
      continue;
    }
    if (arg.startsWith("-")) {
      throw new CliUsageError(`unknown option: ${arg}`);
    }
    positionals.push(arg);
  }
  return { positionals, booleans, values };
}

function getFlag(parsed: ParsedFlags, name: string): string | undefined {
  const list = parsed.values.get(name);
  return list && list.length > 0 ? list[list.length - 1] : undefined;
}

function getAllFlags(parsed: ParsedFlags, name: string): readonly string[] {
  return parsed.values.get(name) ?? [];
}

function parseHeaderFlags(rawHeaders: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of rawHeaders) {
    const colon = raw.indexOf(":");
    if (colon <= 0) throw new Error('Invalid --header flag: expected "Key: Value"');
    const key = raw.slice(0, colon).trim();
    const val = raw.slice(colon + 1).trim();
    if (!key) throw new Error("Invalid --header flag: header name cannot be empty");
    out[key] = val;
  }
  return out;
}

function parseBodyFlag(raw: string | undefined): unknown {
  if (raw === undefined || raw.trim() === "") return undefined;
  return tryParseJsonHeuristic(raw, { primitives: true });
}

function sanitizeFilenameSegment(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "root"
  );
}

function defaultCaptureFile(service: string, method: string, rawUrl: string): string {
  let pathSlug: string;
  try {
    const parsed = new URL(rawUrl);
    pathSlug = sanitizeFilenameSegment(parsed.pathname);
  } catch {
    pathSlug = "endpoint";
  }
  return path.posix.join("emulators", "captures", sanitizeFilenameSegment(service), `${method.toLowerCase()}-${pathSlug}.json`);
}

function resolveEmulatorTarget(
  emulatorUrl: string,
  explicitPath: string | undefined,
  captureUrl: string,
): { readonly origin: string; readonly requestPath: string } {
  const parsedEmu = new URL(emulatorUrl);
  const origin = parsedEmu.origin;
  if (explicitPath) {
    return { origin, requestPath: explicitPath.startsWith("/") ? explicitPath : `/${explicitPath}` };
  }
  if (parsedEmu.pathname && parsedEmu.pathname !== "/") {
    return { origin, requestPath: `${parsedEmu.pathname}${parsedEmu.search}` };
  }
  try {
    const parsedCapture = new URL(captureUrl);
    return { origin, requestPath: `${parsedCapture.pathname}${parsedCapture.search}` };
  } catch {
    return { origin, requestPath: "/" };
  }
}

function envNameForService(service: string): string {
  return `${service.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_BASE_URL`;
}

function collectCaptureFiles(dirPath: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".json")) out.push(full);
    }
  };
  walk(dirPath);
  return out.sort();
}

function loadAndValidateCapture(filePath: string, displayLabel: string): CapturedExchange {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `Invalid capture JSON (${displayLabel}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return validateCapturedExchange(raw, displayLabel);
}

async function runVerifySubcommand(
  parsed: ParsedFlags,
  resolvedRoot: string,
  manifestPath: string,
  json: boolean,
  out: (line: string) => void,
  fetchImpl?: typeof fetch,
): Promise<number> {
  const service = getFlag(parsed, "service");
  const captureFlag = getFlag(parsed, "capture");
  const emulatorUrl = getFlag(parsed, "emulator-url");
  if (!service) throw new Error("verify requires --service <name>");
  if (!captureFlag) throw new Error("verify requires --capture <file|dir>");
  if (!emulatorUrl) throw new Error("verify requires --emulator-url <url>");

  const captureAbs = path.resolve(resolvedRoot, captureFlag);
  const captureStat = fs.statSync(captureAbs, { throwIfNoEntry: false });
  if (!captureStat) {
    throw new Error(`Capture path not found: ${captureFlag}`);
  }
  const isDir = captureStat.isDirectory();
  const captureFiles = isDir ? collectCaptureFiles(captureAbs) : [captureAbs];
  if (captureFiles.length === 0) {
    throw new Error(`No capture JSON files found in directory: ${captureFlag}`);
  }

  const explicitPath = getFlag(parsed, "path");
  const explicitMethod = getFlag(parsed, "method");
  const headers = parseHeaderFlags(getAllFlags(parsed, "header"));
  const body = parseBodyFlag(getFlag(parsed, "body"));
  const ignoreKeys = getAllFlags(parsed, "ignore-key");
  const allowExtraKeys = parsed.booleans.has("allow-extra-keys");

  const runs: Array<{
    readonly file: string;
    readonly method: string;
    readonly requestPath: string;
    readonly parity: ParityVerificationResult;
  }> = [];

  for (const fileAbs of captureFiles) {
    const displayLabel = path.relative(resolvedRoot, fileAbs).split(path.sep).join("/") || captureFlag;
    const realCapture = loadAndValidateCapture(fileAbs, displayLabel);
    const { origin, requestPath } = resolveEmulatorTarget(
      emulatorUrl,
      explicitPath,
      realCapture.request.url,
    );
    const method = (explicitMethod ?? realCapture.request.method ?? "GET").toUpperCase();
    const parity = await verifyEmulatorParity({
      realCapture,
      emulatorOrigin: origin,
      path: requestPath,
      method,
      headers,
      body,
      diffOptions: {
        allowExtraKeys,
        ...(ignoreKeys.length > 0 ? { ignoreKeys } : {}),
      },
      fetchImpl,
    });
    runs.push({ file: displayLabel, method, requestPath, parity });
  }

  const allOk = runs.every((r) => r.parity.ok);
  const latestVerifiedAt = runs[runs.length - 1]!.parity.verifiedAt;
  let stampedEntry: EmulatorEntry | undefined;
  let manifestWarning: string | undefined;

  if (allOk) {
    const manifest = loadManifest(resolvedRoot, manifestPath);
    const existing = manifest.entries.find((e) => e.service === service);
    const files = existing?.files ?? [];
    if (files.length === 0) {
      manifestWarning = `not stamped verified in ${manifestPath}: emulator entry "${service}" has no tracked files; register its source files in entries[].files first`;
    } else {
      const contractHash = computeContractHash(resolvedRoot, files);
      const newEndpoints = runs.map((r) => `${r.method} ${r.requestPath.split("?")[0]}`);
      const endpoints = [...new Set([...(existing?.verifiedEndpoints ?? []), ...newEndpoints])].sort();
      const defaultCapturesDir = path
        .relative(resolvedRoot, isDir ? captureAbs : path.dirname(captureAbs))
        .split(path.sep)
        .join("/");
      stampedEntry = {
        service,
        kind: existing?.kind ?? "http",
        provider: existing?.provider ?? "vibestack-custom",
        baseUrlEnv: existing?.baseUrlEnv ?? envNameForService(service),
        ...(existing?.docsUrl ? { docsUrl: existing.docsUrl } : {}),
        files,
        status: "verified",
        contractHash,
        verifiedAt: latestVerifiedAt,
        verifiedEndpoints: endpoints,
        ...(existing?.capturesDir ? { capturesDir: existing.capturesDir } : { capturesDir: defaultCapturesDir }),
        ...(existing?.notes ? { notes: existing.notes } : {}),
        ...(existing?.startCommand ? { startCommand: existing.startCommand } : {}),
        ...(existing?.port !== undefined ? { port: existing.port } : {}),
        ...(existing?.healthPath ? { healthPath: existing.healthPath } : {}),
      };
      saveManifest(resolvedRoot, upsertManifestEntry(manifest, stampedEntry), manifestPath);
    }
  }

  if (!isDir) {
    const single = runs[0]!;
    if (json) {
      out(
        JSON.stringify(
          {
            ok: single.parity.ok,
            service,
            emulatorUrl: single.parity.emulatorUrl,
            method: single.parity.method,
            verifiedAt: single.parity.verifiedAt,
            issues: single.parity.issues,
            ...(stampedEntry ? { manifestEntry: stampedEntry } : {}),
            ...(manifestWarning ? { warning: manifestWarning } : {}),
          },
          null,
          2,
        ),
      );
    } else if (single.parity.ok) {
      out(`✓ Verified ${service} (${single.method} ${single.requestPath}) against ${captureFlag}`);
      if (stampedEntry) {
        out(`  stamped verified in ${manifestPath} (contractHash: ${stampedEntry.contractHash.slice(0, 12)}…)`);
      } else if (manifestWarning) {
        out(`  note: ${manifestWarning}`);
      }
    } else {
      out(`✗ Parity mismatch for ${service} (${single.method} ${single.requestPath}):`);
      for (const issue of single.parity.issues) {
        out(`  - ${issue.message}`);
      }
    }
    return single.parity.ok ? 0 : 1;
  }

  const allIssues = runs.flatMap((r) => r.parity.issues.map((issue) => ({ ...issue, file: r.file })));
  if (json) {
    out(
      JSON.stringify(
        {
          ok: allOk,
          service,
          captureDir: path.relative(resolvedRoot, captureAbs).split(path.sep).join("/"),
          verifiedAt: latestVerifiedAt,
          count: runs.length,
          results: runs.map((r) => ({
            file: r.file,
            ok: r.parity.ok,
            method: r.method,
            emulatorUrl: r.parity.emulatorUrl,
            issues: r.parity.issues,
          })),
          issues: allIssues,
          ...(stampedEntry ? { manifestEntry: stampedEntry } : {}),
          ...(manifestWarning ? { warning: manifestWarning } : {}),
        },
        null,
        2,
      ),
    );
  } else {
    for (const r of runs) {
      if (r.parity.ok) {
        out(`✓ Verified ${service} (${r.method} ${r.requestPath}) against ${r.file}`);
      } else {
        out(`✗ Parity mismatch for ${service} (${r.method} ${r.requestPath}) [${r.file}]:`);
        for (const issue of r.parity.issues) {
          out(`  - ${issue.message}`);
        }
      }
    }
    if (allOk) {
      if (stampedEntry) {
        out(
          `  stamped verified in ${manifestPath} (${runs.length} captures, contractHash: ${stampedEntry.contractHash.slice(0, 12)}…)`,
        );
      } else if (manifestWarning) {
        out(`  note: ${manifestWarning}`);
      }
    }
  }
  return allOk ? 0 : 1;
}

/** Run `vibestack emulate <audit|status|capture|verify>` and return a process exit code. */
export async function runEmulateCommand(
  args: readonly string[],
  root: string,
  io?: EmulateCliIo,
): Promise<number> {
  const writeOut = io?.stdout ?? ((text: string) => { process.stdout.write(text); });
  const writeErr = io?.stderr ?? ((text: string) => { process.stderr.write(text); });
  const out = (line: string): void => { writeOut(`${line}\n`); };
  const err = (line: string): void => { writeErr(`${line}\n`); };
  const resolvedRoot = path.resolve(root);
  const [subcommand, ...rest] = args;

  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    out(EMULATE_USAGE);
    return 0;
  }

  const fail = (error: unknown, json: boolean, exitCode = 1): number => {
    const message = redactStringSecrets(error instanceof Error ? error.message : String(error));
    if (json) out(JSON.stringify({ ok: false, error: message }));
    else err(message);
    return exitCode;
  };
  const wantsJson = rest.includes("--json");

  let parsed: ParsedFlags;
  try {
    parsed = parseFlags(rest);
  } catch (error) {
    return fail(error, wantsJson, error instanceof CliUsageError ? 2 : 1);
  }

  if (parsed.booleans.has("help")) {
    out(EMULATE_USAGE);
    return 0;
  }

  const positionalCommands = new Set(["start", "stop", "ps"]);
  const noPositionalCommands = new Set(["audit", "status", "capture", "verify"]);
  if (noPositionalCommands.has(subcommand) && parsed.positionals.length > 0) {
    return fail(
      new CliUsageError(`${subcommand} takes no positional arguments (got ${parsed.positionals.join(", ")})`),
      parsed.booleans.has("json"),
      2,
    );
  }
  if (positionalCommands.has(subcommand)) {
    if (parsed.positionals.length > 1) {
      return fail(
        new CliUsageError(`${subcommand} takes at most one service name (got ${parsed.positionals.join(", ")})`),
        parsed.booleans.has("json"),
        2,
      );
    }
    const serviceFlag = getFlag(parsed, "service");
    if (serviceFlag !== undefined && parsed.positionals.length === 1 && parsed.positionals[0] !== serviceFlag) {
      return fail(
        new CliUsageError(
          `${subcommand} got two service names: ${parsed.positionals[0]} and --service ${serviceFlag}`,
        ),
        parsed.booleans.has("json"),
        2,
      );
    }
  }

  const json = parsed.booleans.has("json");
  const manifestPath = getFlag(parsed, "manifest") ?? DEFAULT_MANIFEST_PATH;

  try {
    if (subcommand === "audit") {
      const audit = auditExternalServices(resolvedRoot, { manifestPath });
      if (json) {
        out(JSON.stringify(audit, null, 2));
      } else {
        out(`External service audit (${audit.scannedFiles} src files scanned):`);
        if (audit.services.length === 0) {
          out("  No external services detected.");
        }
        for (const svc of audit.covered) {
          const status = svc.manifestEntry?.effectiveStatus ?? "unknown";
          out(`  ✓ ${svc.service} (${status}, ${svc.references.length} ref${svc.references.length === 1 ? "" : "s"})`);
        }
        for (const svc of audit.uncovered) {
          const first = svc.references[0];
          const where = first ? ` — e.g. ${first.file}:${first.line} (${first.kind}: ${first.value})` : "";
          out(`  ✗ ${svc.service} (uncovered${where})`);
        }
        if (audit.uncovered.length > 0) {
          out(`\n${audit.uncovered.length} uncovered external service(s). Register emulators in ${manifestPath}.`);
        }
      }
      return audit.ok ? 0 : 1;
    }

    if (subcommand === "status") {
      const strictVerified = parsed.booleans.has("strict-verified");
      const manifest = loadManifest(resolvedRoot, manifestPath);
      const status = resolveManifestStatus(resolvedRoot, manifest, manifestPath);
      const hasWarnings = status.summary.unverified > 0 || status.summary.stale > 0;
      const ok = !strictVerified || !hasWarnings;

      if (json) {
        out(
          JSON.stringify(
            {
              ok,
              strictVerified,
              ...status,
            },
            null,
            2,
          ),
        );
      } else {
        out(
          `Emulator status (${status.manifestPath}): ${status.summary.verified} verified, ` +
            `${status.summary.unverified} unverified, ${status.summary.stale} stale`,
        );
        if (status.entries.length === 0) {
          out("  No emulators registered.");
        }
        for (const entry of status.entries) {
          const badge = entry.effectiveStatus === "verified" ? "✓" : "!";
          const detail = entry.reason ? ` — ${entry.reason}` : entry.verifiedAt ? ` (verified ${entry.verifiedAt})` : "";
          out(`  ${badge} ${entry.service} [${entry.effectiveStatus}] (${entry.provider}, ${entry.kind})${detail}`);
        }
        if (hasWarnings) {
          out(
            `\nwarning: ${status.summary.unverified} unverified and ${status.summary.stale} stale emulator(s). ` +
              `Run \`vibestack emulate capture\` + \`vibestack emulate verify\` with local credentials to verify.`,
          );
        }
      }
      return ok ? 0 : 1;
    }

    if (subcommand === "capture") {
      const service = getFlag(parsed, "service");
      const url = getFlag(parsed, "url");
      if (!service) throw new Error("capture requires --service <name>");
      if (!url) throw new Error("capture requires --url <url>");
      const method = (getFlag(parsed, "method") ?? "GET").toUpperCase();
      const headers = parseHeaderFlags(getAllFlags(parsed, "header"));
      const body = parseBodyFlag(getFlag(parsed, "body"));
      const outRel = getFlag(parsed, "out") ?? defaultCaptureFile(service, method, url);
      const outAbs = path.resolve(resolvedRoot, outRel);

      const exchange = await captureExchange({
        method,
        url,
        headers,
        body,
        fetchImpl: io?.fetchImpl,
      });
      saveCapture(outAbs, exchange);

      const result = {
        ok: true,
        service,
        outFile: path.relative(resolvedRoot, outAbs).split(path.sep).join("/"),
        capturedAt: exchange.capturedAt,
        status: exchange.response.status,
        contentType: exchange.shape.contentType,
        shape: exchange.shape,
      };
      if (json) {
        out(JSON.stringify(result, null, 2));
      } else {
        out(`✓ Captured ${method} ${exchange.request.url} -> HTTP ${exchange.response.status} (${exchange.shape.contentType || "unknown"})`);
        out(`  wrote redacted contract capture to ${result.outFile}`);
      }
      return 0;
    }

    if (subcommand === "verify") {
      return await runVerifySubcommand(parsed, resolvedRoot, manifestPath, json, out, io?.fetchImpl);
    }

    if (subcommand === "start" || subcommand === "stop") {
      const service = getFlag(parsed, "service") ?? parsed.positionals[0];
      const timeoutRaw = getFlag(parsed, "timeout");
      let timeoutMs: number | undefined;
      if (timeoutRaw !== undefined) {
        const parsedTimeout = Number.parseInt(timeoutRaw, 10);
        if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
          throw new CliUsageError(`--timeout must be a positive integer (got ${timeoutRaw})`);
        }
        timeoutMs = parsedTimeout;
      }
      if (subcommand === "start") {
        const started = await startEmulators(resolvedRoot, {
          service,
          manifestPath,
          timeoutMs,
          fetchImpl: io?.fetchImpl,
        });
        if (json) {
          out(JSON.stringify({ ok: true, started }, null, 2));
        } else {
          for (const proc of started) {
            const verb = proc.alreadyRunning ? "Already running" : "Started";
            const where = proc.url ? ` at ${proc.url}` : "";
            out(`✓ ${verb} ${proc.service} (pid ${proc.pid}${where}) [${proc.baseUrlEnv}]`);
          }
        }
        return 0;
      }
      const stopped = await stopEmulators(resolvedRoot, { service, timeoutMs });
      if (json) {
        out(JSON.stringify({ ok: true, stopped }, null, 2));
      } else if (stopped.length === 0) {
        out("No running emulators to stop.");
      } else {
        for (const item of stopped) {
          if (item.wasRunning) out(`✓ Stopped ${item.service} (pid ${item.pid})`);
          else if (item.stopped) out(`- Cleaned stale state for ${item.service}`);
          else out(`- ${item.service} is not running`);
        }
      }
      return 0;
    }

    if (subcommand === "ps") {
      const service = getFlag(parsed, "service") ?? parsed.positionals[0];
      const status = await listEmulatorProcesses(resolvedRoot, { service, fetchImpl: io?.fetchImpl });
      if (json) {
        out(
          JSON.stringify(
            {
              ok: true,
              total: status.running.length,
              running: status.running,
              pruned: status.pruned,
            },
            null,
            2,
          ),
        );
      } else if (status.running.length === 0) {
        out("No running emulators.");
      } else {
        for (const proc of status.running) {
          const badge = proc.healthy ? "✓" : "!";
          const where = proc.url ? ` ${proc.url}` : "";
          out(`  ${badge} ${proc.service} (pid ${proc.pid}${where}) [${proc.baseUrlEnv}]`);
        }
      }
      return 0;
    }
  } catch (error) {
    return fail(error, json, error instanceof CliUsageError ? 2 : 1);
  }

  if (json) {
    out(JSON.stringify({ ok: false, error: `unknown emulate command: ${subcommand}` }));
  } else {
    err(`unknown emulate command: ${subcommand}\n\n${EMULATE_USAGE}`);
  }
  return 1;
}
