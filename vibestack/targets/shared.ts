import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { exec, formatStamp, onPath } from "../run.ts";
import type { TestProfile } from "../testing/profile.ts";
import { fileDigest } from "../util.ts";

export function findBinaryIn(name: string, extraDirs: readonly string[] = []): string | undefined {
  const fromPath = onPath(name);
  if (fromPath) return fromPath;
  for (const dir of extraDirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

export function collectOwnerFiles(
  dir: string,
  skipDirs: ReadonlySet<string>,
  predicate: (name: string) => boolean,
  out: string[] = [],
): string[] {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const item of entries) {
    if (skipDirs.has(item.name)) continue;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      collectOwnerFiles(full, skipDirs, predicate, out);
    } else if (item.isFile() && predicate(item.name)) {
      out.push(full);
    }
  }
  return out;
}

export function computeOwnerFastStamps(
  root: string,
  files: readonly string[],
  clock?: { maxCtimeMs: number },
  bins?: readonly { name: string; path: string | undefined }[],
): readonly [string, string][] {
  const stamps: [string, string][] = [];
  for (const file of files) {
    try {
      const stat = fs.statSync(file, { bigint: true });
      const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
      if (clock && ctimeMs > clock.maxCtimeMs) clock.maxCtimeMs = ctimeMs;
      stamps.push([path.relative(root, file).replaceAll(path.sep, "/"), formatStamp(stat)]);
    } catch {
      continue;
    }
  }
  for (const bin of bins ?? []) {
    if (!bin.path) continue;
    try {
      const stat = fs.statSync(bin.path, { bigint: true });
      stamps.push([`bin:${bin.name}`, formatStamp(stat)]);
    } catch {
      continue;
    }
  }
  return stamps;
}

export function computeOwnerFingerprint(
  ownerDir: string,
  files: readonly string[],
  tag: string,
  kind: "types" | "tests" | "driver",
  mode: TestProfile,
): string | undefined {
  if (!files.length) return undefined;
  const hash = createHash("sha256");
  hash.update(`${tag}\0${kind}\0${mode}\0`);
  for (const file of files) {
    const rel = path.relative(ownerDir, file).replaceAll(path.sep, "/");
    hash.update(rel);
    hash.update("\0");
    hash.update(fileDigest(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

const toolVersionCache = new Map<string, string | undefined>();
const toolVersionInFlight = new Map<string, Promise<string | undefined>>();

export function clearToolVersionCache(): void {
  toolVersionCache.clear();
  toolVersionInFlight.clear();
}

export async function probeToolVersion(
  exe: string | undefined,
  args: string[],
  cwd: string,
): Promise<string | undefined> {
  if (!exe) return undefined;
  const key = `${exe}\0${args.join("\0")}\0${path.resolve(cwd)}`;
  if (toolVersionCache.has(key)) return toolVersionCache.get(key);
  const pending = toolVersionInFlight.get(key);
  if (pending) return pending;
  const task = (async () => {
    try {
      const r = await exec(exe, args, cwd);
      const version = r.status === 0 ? r.stdout.trim().split("\n")[0] : undefined;
      toolVersionCache.set(key, version);
      return version;
    } catch {
      toolVersionCache.set(key, undefined);
      return undefined;
    } finally {
      toolVersionInFlight.delete(key);
    }
  })();
  toolVersionInFlight.set(key, task);
  return task;
}

function isCargoNetworkFailure(output: string): boolean {
  return /failed to download|could not connect|network|failed to get `|spurious network|failed to query replaced source|Could not resolve host/i.test(output);
}

export async function runCargoCommand(
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
  cancellation?: AbortSignal,
): Promise<{ ok: boolean; output: string }> {
  const cargoExe = findBinaryIn("cargo");
  if (!cargoExe) return { ok: false, output: "cargo is not installed or not on PATH" };
  const runEnv = env ? { ...process.env, ...env } : process.env;
  const first = await exec(cargoExe, args, cwd, runEnv, undefined, cancellation);
  const firstOut = `${first.stdout}\n${first.stderr}`.trim();
  if (first.status === 0 && !first.stopped) return { ok: true, output: firstOut };
  if (!args.includes("--offline") && isCargoNetworkFailure(firstOut)) {
    const retry = await exec(cargoExe, [args[0], "--offline", ...args.slice(1)], cwd, runEnv, undefined, cancellation);
    const retryOut = `${retry.stdout}\n${retry.stderr}`.trim();
    if (retry.status === 0 && !retry.stopped) return { ok: true, output: retryOut };
    return { ok: false, output: retryOut || firstOut };
  }
  return { ok: false, output: first.stopped ? `${first.stopped}\n${firstOut}`.trim() : firstOut };
}

export function finishVerifyOutcome(
  ok: boolean,
  output: string,
  okSummary: string,
  failSummary: string,
  onSuccess?: () => void,
): { readonly ok: boolean; readonly summary: string; readonly detail: string; readonly cacheable: boolean } {
  if (ok) onSuccess?.();
  return {
    ok,
    summary: ok ? okSummary : failSummary,
    detail: ok ? "" : output,
    cacheable: ok,
  };
}

export async function runVerifyTool(
  exe: string,
  args: string[],
  cwd: string,
  okSummary: string,
  failSummary: string,
  cancellation?: AbortSignal,
  onSuccess?: () => void,
): Promise<{ readonly ok: boolean; readonly summary: string; readonly detail: string; readonly cacheable: boolean }> {
  const r = await exec(exe, args, cwd, process.env, undefined, cancellation);
  const out = `${r.stdout}\n${r.stderr}`.trim();
  return finishVerifyOutcome(r.status === 0 && !r.stopped, out, okSummary, failSummary, onSuccess);
}
