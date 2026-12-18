#!/usr/bin/env node
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { absoluteEntries } from "./path-entries.ts";

// Before anything runs: the check and every tool it starts run on PATH's absolute entries alone (path-entries.ts).
if (process.env.PATH !== undefined) process.env.PATH = absoluteEntries(process.env.PATH);
if (!process.env.NODE_COMPILE_CACHE) {
  const compiled = module.enableCompileCache?.();
  if (compiled?.directory) process.env.NODE_COMPILE_CACHE ??= compiled.directory;
}
// eslint-disable-next-line no-control-regex
export function specCmdText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function specCmdSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const specCmdValueIdFields = new Set(["command", "mode", "platform", "kind", "source"])
const specCmdValueSourceFields = new Set([])
export function specCmdValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (specCmdValueIdFields.has(field)) return specCmdText(value)
    if (specCmdValueSourceFields.has(field)) return specCmdSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(specCmdValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = specCmdText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (specCmdValueIdFields.has(field) || specCmdValueSourceFields.has(field)) ? field : clean
      const cleaned = specCmdValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function specCmdName(value: unknown): string {
  return typeof value === "string" ? specCmdText(value) : ""
}

const [rawCommand, ...rawRest] = process.argv.slice(2);
const command = rawCommand === undefined ? undefined : specCmdText(rawCommand);
const rest = rawRest.map((arg) => arg.startsWith("-") ? specCmdText(arg) : arg);
const needsNode26 = () => {
  if (Number(process.versions.node.split(".")[0]) >= 26) return false;
  const error = `spec needs Node 26 or later; this is Node ${process.versions.node}`;
  const next = "switch to Node 26 or later and rerun the same command";
  if (rest.includes("--json") && command === "check") {
    const failure = { ok: false, stage: "check", summary: error, detail: "" };
    console.log(JSON.stringify(failure));
    console.log(JSON.stringify({ ok: false, results: [failure], next, wrote: {} }));
  } else if (rest.includes("--json") && command === "doctor") {
    console.log(JSON.stringify({ ok: false, checks: [{ name: "node", status: "fail", detail: error }], next }));
  } else if (rest.includes("--json") && command === "qa") {
    console.log(JSON.stringify({ ok: false, error, next }));
  } else console.error(`${error}\n\nnext: ${next}`);
  process.exitCode = 1;
  return true;
};
const fastDir = (args: string[], allowed: readonly string[]): { root: string; flags: string[] } | undefined => {
  const cleaned = args.slice();
  const sep = cleaned.indexOf("--");
  if (sep >= 0) cleaned.splice(sep, 1);
  const dirs = cleaned.filter((arg) => !allowed.includes(arg.startsWith("-") ? specCmdText(arg) : arg));
  if (dirs.length > 1 || (dirs.length === 1 && dirs[0].startsWith("-"))) return undefined;
  let root = process.cwd();
  if (dirs.length === 1) {
    const candidate = path.resolve(root, dirs[0]);
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) return undefined;
    root = candidate;
    cleaned.splice(cleaned.indexOf(dirs[0]), 1);
  }
  return { root, flags: cleaned };
};
const DEVICE_USAGE = "usage: vibestack device [<dir>] [--capacitor|--tauri|--uniffi] [--ios|--android] [--target <id>] [--simulator <id>] [--scheme <name>] [--bundle-id <id>] [--activity <component>] [--crate-dir <dir>] [--library <name>] [--port <n>] [--host <h>] [--url <url>] [--allow-exposure] [--json]";

interface ParsedDeviceArgs {
  readonly help: boolean;
  readonly json: boolean;
  readonly mode?: "capacitor" | "tauri" | "uniffi";
  readonly platform?: "ios" | "android";
  readonly target?: string;
  readonly simulator?: string;
  readonly scheme?: string;
  readonly bundleId?: string;
  readonly activity?: string;
  readonly crateDir?: string;
  readonly library?: string;
  readonly port?: number;
  readonly host?: string;
  readonly url?: string;
  readonly appDir?: string;
  readonly allowExposure: boolean;
  readonly error?: string;
}

function parseDeviceArgs(rawArgv: readonly string[]): ParsedDeviceArgs {
  const argv = rawArgv.map((arg) => arg.startsWith("-") ? specCmdText(arg) : arg);
  const help = argv.includes("-h") || argv.includes("--help");
  const json = argv.includes("--json");
  let allowExposure = false;
  let mode: "capacitor" | "tauri" | "uniffi" | undefined;
  let platform: "ios" | "android" | undefined;
  let target: string | undefined;
  let simulator: string | undefined;
  let scheme: string | undefined;
  let bundleId: string | undefined;
  let activity: string | undefined;
  let crateDir: string | undefined;
  let library: string | undefined;
  let port: number | undefined;
  let host: string | undefined;
  let url: string | undefined;
  let appDir: string | undefined;

  if (help) return { help, json, allowExposure };
  const fail = (error: string): ParsedDeviceArgs => ({ help, json, allowExposure, error });
  const takeValue = (flag: string, inline: string | undefined, next: string | undefined): { value?: string; consumed: boolean; error?: string } => {
    if (inline !== undefined) return inline ? { value: inline, consumed: false } : { consumed: false, error: `${flag} requires a value` };
    if (next === undefined || next.startsWith("-")) return { consumed: false, error: `${flag} requires a value` };
    return { value: next, consumed: true };
  };

  const valueFlags = new Set([
    "--target", "--simulator", "--scheme", "--bundle-id", "--activity",
    "--crate-dir", "--library", "--port", "--host", "--url", "--app",
  ]);

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === "--" || raw === "--json") continue;
    if (raw === "--allow-exposure") { allowExposure = true; continue; }
    if (raw === "--capacitor" || raw === "--tauri" || raw === "--uniffi") {
      const nextMode = raw.slice(2) as "capacitor" | "tauri" | "uniffi";
      if (mode && mode !== nextMode) return fail("pass at most one of --capacitor, --tauri, or --uniffi");
      mode = nextMode;
      continue;
    }
    if (raw === "--ios" || raw === "--android") {
      const nextPlatform = raw.slice(2) as "ios" | "android";
      if (platform && platform !== nextPlatform) return fail("pass either --ios or --android, not both");
      platform = nextPlatform;
      continue;
    }
    const eq = raw.indexOf("=");
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;
    if (valueFlags.has(flag)) {
      const taken = takeValue(flag, inline, argv[i + 1]);
      if (taken.error || taken.value === undefined) return fail(taken.error ?? `${flag} requires a value`);
      if (taken.consumed) i++;
      if (flag === "--port") {
        const parsed = Number(taken.value);
        if (!Number.isInteger(parsed) || parsed <= 0 || parsed >= 65536) return fail(`--port takes a port number, not "${taken.value}"`);
        port = parsed;
      } else if (flag === "--target") {
        target = taken.value;
      } else if (flag === "--simulator") {
        simulator = taken.value;
      } else if (flag === "--scheme") {
        scheme = taken.value;
      } else if (flag === "--bundle-id") {
        bundleId = taken.value;
      } else if (flag === "--activity") {
        activity = taken.value;
      } else if (flag === "--crate-dir") {
        crateDir = taken.value;
      } else if (flag === "--library") {
        library = taken.value;
      } else if (flag === "--host") {
        host = taken.value;
      } else if (flag === "--url") {
        url = taken.value;
      } else {
        appDir = taken.value;
      }
      continue;
    }
    if (raw.startsWith("-")) return fail(`unknown option: ${raw}`);
    if (appDir !== undefined) return fail(`unexpected argument: ${raw}`);
    appDir = raw;
  }

  if (target && simulator && target !== simulator) {
    return fail("pass either --target or --simulator, not conflicting values");
  }

  return { help, json, mode, platform, target, simulator, scheme, bundleId, activity, crateDir, library, port, host, url, appDir, allowExposure };
}

function findLocalCapBin(startDir: string): string | undefined {
  const name = process.platform === "win32" ? "cap.cmd" : "cap";
  let current = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(current, "node_modules", ".bin", name);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function runDeviceCommand(argv: readonly string[], cwd: string): Promise<number> {
  const parsed = parseDeviceArgs(argv);
  if (parsed.help) {
    console.log(DEVICE_USAGE);
    return 0;
  }
  const emitError = (code: string, message: string, exitCode: number): number => {
    if (parsed.json) console.log(JSON.stringify({ ok: false, code, message }));
    else console.error(message);
    return exitCode;
  };
  if (parsed.error) return emitError("INVALID_OPTION", parsed.error, 2);

  const appDir = path.resolve(cwd, parsed.appDir ?? ".");
  if (!fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) {
    return emitError("INVALID_OPTION", `not an existing project directory: ${appDir}`, 2);
  }

  const native = await import("./device-native.ts");
  const mode = parsed.mode ?? native.detectNativeMode(appDir);
  const hostForUrl = parsed.host ?? "127.0.0.1";
  const bracketedHost = hostForUrl.includes(":") && !hostForUrl.startsWith("[") ? `[${hostForUrl}]` : hostForUrl;
  const serverUrl = mode === "capacitor" ? (parsed.url ?? `http://${bracketedHost}:${String(parsed.port ?? 5173)}`) : parsed.url;
  const capBin = mode === "capacitor" ? (findLocalCapBin(appDir) ?? findLocalCapBin(cwd)) : undefined;

  try {
    const resolvedTarget = parsed.target ?? parsed.simulator;
    if (mode === "web") {
      const web = await import("./device-web.ts");
      const webResult = await web.runWebDevice({
        appDir,
        ...(parsed.platform ? { platform: parsed.platform } : {}),
        ...(parsed.host ? { host: parsed.host } : {}),
        ...(parsed.port !== undefined ? { port: parsed.port } : {}),
        ...(resolvedTarget ? { target: resolvedTarget } : {}),
        ...(parsed.url ? { serverUrl: parsed.url } : {}),
      });
      if (parsed.json) {
        console.log(JSON.stringify({
          ok: true,
          mode: webResult.mode,
          platform: webResult.platform,
          appDir: webResult.appDir,
          localUrl: webResult.localUrl,
          networkUrls: webResult.networkUrls,
          port: webResult.port,
          reused: webResult.reused,
          ...(webResult.warning ? { warning: webResult.warning } : {}),
          steps: webResult.steps.map((r) => ({ label: r.step.label, command: r.step.command, args: r.step.args, exitCode: r.exitCode })),
        }));
        webResult.child?.kill("SIGTERM");
      } else {
        if (webResult.warning) console.warn(webResult.warning);
        console.log(`Local:   ${webResult.localUrl}`);
        for (const netUrl of webResult.networkUrls) console.log(`Network: ${netUrl}`);
        if (webResult.qr) console.log(`\n${webResult.qr}\n`);
        for (const stepResult of webResult.steps) {
          console.log(`✓ ${stepResult.step.label}`);
          if (stepResult.stdout.trim()) console.log(stepResult.stdout.trimEnd());
        }
        if (webResult.child && !parsed.platform) {
          await new Promise<void>((resolve) => {
            const stop = () => {
              webResult.child?.kill("SIGTERM");
              resolve();
            };
            process.once("SIGINT", stop);
            process.once("SIGTERM", stop);
            webResult.child?.once("exit", () => resolve());
          });
        }
      }
      return 0;
    }

    const result = await native.runNativeDevice({
      appDir,
      mode,
      ...(parsed.platform ? { platform: parsed.platform } : {}),
      ...(serverUrl ? { serverUrl } : {}),
      ...(parsed.host ? { host: parsed.host } : {}),
      ...(resolvedTarget ? { target: resolvedTarget } : {}),
      ...(parsed.scheme ? { scheme: parsed.scheme } : {}),
      ...(parsed.bundleId ? { bundleId: parsed.bundleId } : {}),
      ...(parsed.activity ? { androidActivity: parsed.activity } : {}),
      ...(parsed.crateDir ? { crateDir: parsed.crateDir } : {}),
      ...(parsed.library ? { libraryName: parsed.library } : {}),
      ...(parsed.port !== undefined ? { ports: [parsed.port] } : {}),
      ...(parsed.allowExposure ? { allowExposure: true } : {}),
      ...(capBin ? { capBin } : {}),
    });
    if (parsed.json) {
      console.log(JSON.stringify({
        ok: true,
        mode: result.mode,
        platform: result.platform,
        appDir: result.plan.appDir,
        ...(result.plan.serverUrl ? { serverUrl: result.plan.serverUrl } : {}),
        ...(result.plan.warning ? { warning: result.plan.warning } : {}),
        steps: result.results.map((r) => ({ label: r.step.label, command: r.step.command, args: r.step.args, exitCode: r.exitCode })),
      }));
    } else {
      if (result.plan.warning) console.warn(result.plan.warning);
      for (const stepResult of result.results) {
        console.log(`✓ ${stepResult.step.label}`);
        if (stepResult.stdout.trim()) console.log(stepResult.stdout.trimEnd());
      }
    }
    return 0;
  } catch (error: unknown) {
    if (error instanceof native.NativeDeviceError) {
      return emitError(error.code, error.message, error.code === "COMMAND_FAILED" ? 1 : 2);
    }
    return emitError("COMMAND_FAILED", error instanceof Error ? error.message : String(error), 1);
  }
}

const stripDoubleDash = (args: readonly string[]): string[] => {
  const out = args.slice();
  const sep = out.indexOf("--");
  if (sep >= 0) out.splice(sep, 1);
  return out;
};
const extractSingleDir = (args: string[], allowedFlags: readonly string[]): string | undefined => {
  const dirs = args.filter((arg) => !allowedFlags.includes(arg));
  if (dirs.length === 1 && !dirs[0].startsWith("-")) {
    const dir = dirs[0];
    args.splice(args.indexOf(dir), 1);
    return dir;
  }
  return undefined;
};
const fitsPattern = (given: readonly string[], allowed: readonly (readonly string[])[]): boolean =>
  allowed.some((pattern) => pattern.length === given.length && pattern.every((x, i) => x === "*" || x === given[i]));
const printUsageError = async () => {
  console.error((await import("./commands.ts")).USAGE);
  process.exitCode = 2;
};

if (import.meta.main) {
if (!command) {
  await printUsageError();
} else if (command === "--help" || command === "-h") {
  if (stripDoubleDash(rest).length === 0) console.log((await import("./commands.ts")).USAGE);
  else await printUsageError();
} else if (command === "doctor") {
  if (!needsNode26()) {
    const args = stripDoubleDash(rest);
    const json = args.includes("--json");
    const diagnostic = (name: string, detail: string, next: string, code: number) => {
      if (json) console.log(JSON.stringify({ ok: false, checks: [{ name, status: "fail", detail }], next }));
      else console.error(`${detail}\n\nnext: ${next}`);
      process.exitCode = code;
    };
    try {
      const allowed = ["--install-dafny", "--install", "--json"] as const;
      const dir = extractSingleDir(args, allowed);
      if (args.every((arg) => (allowed as readonly string[]).includes(arg)) && !(args.includes("--install") && args.includes("--install-dafny"))) {
        const targetRoot = dir ? (await import("./util.ts")).projectRoot(dir) : process.cwd();
        const { doctor, formatDoctorReport } = await import("./doctor.ts");
        const report = await doctor(targetRoot, {
          install: args.includes("--install") ? "all" : args.includes("--install-dafny") ? "dafny" : "none",
        });
        const scoped = dir && report.next ? { ...report, next: report.next + ". Run commands from " + JSON.stringify(dir) } : report;
        console.log(json ? JSON.stringify(scoped) : formatDoctorReport(scoped));
        process.exitCode = report.ok ? 0 : 1;
      } else if (json) diagnostic("arguments", "doctor takes one project directory and at most one install mode", "check the arguments with `vibestack --help` and rerun doctor", 2);
      else await printUsageError();
    } catch (e) {
      diagnostic("doctor", (e as Error).message, "fix the project path or setup error and rerun doctor in the target project", 1);
    }
  }
} else if (command === "init") {
  if (!needsNode26()) {
    try {
      const args = stripDoubleDash(rest);
      const { parseInitArgs } = await import("./commands.ts");
      const { dir, options: initOpts } = parseInitArgs(args);
      const targetRoot = dir ? (await import("./util.ts")).projectRoot(dir) : process.cwd();
      const { initProject } = await import("./upgrade.ts");
      const done = initProject(targetRoot, initOpts);
      console.log(done.length ? `added: ${done.join(", ")}` : "nothing to add: everything is already there");
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "upgrade") {
  if (!needsNode26()) {
    try {
      const args = stripDoubleDash(rest);
      const [{ parseUpgradeArgs }, { upgradeProject, formatUpgradeResult }] = await Promise.all([
        import("./commands.ts"),
        import("./upgrade.ts"),
      ]);
      const summary = await upgradeProject(process.cwd(), parseUpgradeArgs(args));
      if (!summary.handedOff) console.log(formatUpgradeResult(summary));
      if (summary.doctor && !summary.doctor.ok) process.exitCode = 1;
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "studio") {
  if (!needsNode26()) {
    const args = stripDoubleDash(rest);
    if (fitsPattern(args.filter((arg) => arg !== "--open"), [[], ["*"], ["--port", "*"], ["*", "--port", "*"]])) {
      (await import("./commands.ts")).launchStudio(process.cwd(), args);
    } else {
      await printUsageError();
    }
  }
} else if (command === "create") {
  if (!needsNode26()) {
    (await import("./commands.ts")).launchCreate(process.cwd(), rest);
  }
} else if (command === "cache") {
  if (!needsNode26()) {
    try {
      const args = stripDoubleDash(rest);
      const dir = extractSingleDir(args, ["why", "--json"]);
      if (args[0] === "why" && args.slice(1).every((arg) => arg === "--json")) {
        const targetRoot = dir ? (await import("./util.ts")).projectRoot(dir) : process.cwd();
        const [{ explainMisses }, { showMisses }] = await Promise.all([
          import("./cache.ts"),
          import("./commands.ts"),
        ]);
        const explained = explainMisses(targetRoot);
        console.log(args.includes("--json") ? JSON.stringify(explained) : showMisses(explained));
      } else {
        await printUsageError();
      }
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "new") {
  if (!needsNode26()) {
    try {
      const args = stripDoubleDash(rest);
      if (args.length <= 1) {
        const [{ createNewSpec }, { badSpecName, specFiles, specName }] = await Promise.all([
          import("./commands.ts"),
          import("./parse.ts"),
        ]);
        console.log(`wrote ${createNewSpec(process.cwd(), args[0] ?? "", { badSpecName, specFiles, specName })}; run \`pnpm check\``);
      } else {
        await printUsageError();
      }
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "stories" || command === "tokens") {
  process.argv.splice(2, 1);
  await (command === "stories" ? import("./stories/cli.ts") : import("./design/cli.ts"));
} else if (command === "device") {
  if (!needsNode26()) {
    process.exitCode = await runDeviceCommand(rest, process.cwd());
  }
} else if (command === "tasks") {
  if (!needsNode26()) {
    try {
      const code = await (await import("./tasks.ts")).runTasks(process.cwd(), rest);
      process.exitCode = code ?? 1;
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "worktrees" && rest[0] === "hook" && rest[1] === "pre-tool") {
  process.exitCode = (await import("./guard.ts")).preToolCommand(process.cwd());
} else if (command === "worktrees" && rest[0] === "hook") {
  try {
    process.exitCode = await (await import("./worktrees.ts")).hookCommand(process.cwd(), rest.slice(1));
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
} else if (command === "remote") {
  try {
    process.exitCode = await (await import("./remote/cli.ts")).main(rest, process.cwd());
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
} else if (command === "emulate") {
  if (!needsNode26()) {
    try {
      process.exitCode = await (await import("./emulate/cli.ts")).runEmulateCommand(rest, process.cwd());
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "qa") {
  if (!needsNode26()) {
    try {
      process.exitCode = await (await import("./qa/cli.ts")).runQaCommand(rest, process.cwd());
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "compare") {
  if (!needsNode26()) {
    try {
      process.exitCode = await (await import("./compare.ts")).runCompareCommand(rest, process.cwd());
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "mutate") {
  if (!needsNode26()) {
    try {
      process.exitCode = await (await import("./mutate.ts")).runMutateCommand(rest, process.cwd());
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "package") {
  if (!needsNode26()) {
    try {
      process.exitCode = await (await import("./package.ts")).runPackageCommand(rest, process.cwd());
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "worktrees" || command === "clean") {
  if (!needsNode26()) {
    try {
      const sep = rest.indexOf("--");
      if (sep >= 0) rest.splice(sep, 1);
      const mod = await import("./worktrees.ts");
      process.exitCode = await (command === "worktrees" ? mod.worktreesCommand : mod.cleanCommand)(process.cwd(), rest);
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "link" && rest.length <= 1 && !rest[0]?.startsWith("-")) {
  if (!needsNode26()) {
    try {
      const { linkAgents } = await import("./upgrade.ts");
      const target = rest[0] ? (await import("./util.ts")).projectRoot(rest[0]) : process.cwd();
      let noted = false;
      const linked = linkAgents(target, (message) => { noted = true; console.warn(`note: ${message}`); });
      console.log(linked.length ? `linked: ${linked.join(", ")}` : noted ? "no links changed: see the notes above for those left alone" : "links are already up to date");
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "gen" && !rest.includes("--owner") && !rest.includes("--install")) {
  if (!needsNode26()) {
    const parsed = fastDir(rest, ["--if-valid"]);
    const hit = parsed && parsed.flags.length <= 1 && (await import("./gen-fast.ts")).tryFastGen(parsed.root);
    if (!hit) await (await import("./pipeline.ts")).main();
  }
} else if (command === "check") {
  if (!needsNode26()) {
    const started = performance.now();
    const parsed = fastDir(rest, ["--json", "--timings", "--frozen"]);
    const fast = parsed ? await import("./gen-fast.ts") : undefined;
    const hit = parsed && fast?.tryFastCheck(parsed.root, parsed.flags.includes("--frozen"));
    if (hit && fast) {
      const json = parsed.flags.includes("--json");
      const timings = parsed.flags.includes("--timings");
      for (const r of hit.results) console.log(json ? JSON.stringify(r) : fast.showFast(r));
      console.log(json ? JSON.stringify({ ok: true, results: hit.results, next: hit.next, wrote: {} }) : `\nnext: ${hit.next}`);
      if (timings) {
        const summary = `\ntimings:\n  ${"manifest".padEnd(18)}${((performance.now() - started) / 1000).toFixed(2)}s`;
        (json ? console.error : console.log)(summary);
      }
      process.exitCode = 0;
    } else {
      await (await import("./pipeline.ts")).main();
    }
  }
} else {
  await (await import("./pipeline.ts")).main();
}
}
