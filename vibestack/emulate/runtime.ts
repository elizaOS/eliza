import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { parseCommandString } from "../run.ts";
import { DEFAULT_MANIFEST_PATH, type EmulatorEntry, loadManifest } from "./registry.ts";
import { saveJsonAtomic } from "./server.ts";

// eslint-disable-next-line no-control-regex
export function emulatorText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

export function emulatorSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "")
}

export function emulatorValue(value: unknown): unknown {
  if (typeof value === "string") return emulatorText(value)
  if (Array.isArray(value)) return value.map((item) => emulatorValue(item))
  if (typeof value === "object" && value !== null) {
    const plain: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) plain[emulatorText(key)] = emulatorValue(item)
    return plain
  }
  return value
}

export function emulatorName(value: unknown): string {
  return typeof value === "string" ? emulatorText(value) : ""
}

export const EMULATE_STATE_DIR = ".spec-cache/emulate";
const DEFAULT_START_TIMEOUT_MS = 10_000;
const DEFAULT_STOP_TIMEOUT_MS = 3_000;

export interface ParsedEmulatorCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface ManagedEmulatorProcess {
  readonly service: string;
  readonly pid: number;
  readonly startCommand: string;
  readonly baseUrlEnv: string;
  readonly port?: number;
  readonly healthPath?: string;
  readonly url?: string;
  readonly logFile: string;
  readonly startedAt: string;
}

export interface StartedEmulatorProcess extends ManagedEmulatorProcess {
  readonly running: true;
  readonly healthy: boolean;
  readonly alreadyRunning: boolean;
}

export interface EmulatorProcessStatus extends ManagedEmulatorProcess {
  readonly running: boolean;
  readonly healthy: boolean;
}

export interface StoppedEmulatorProcess {
  readonly service: string;
  readonly pid?: number;
  readonly stopped: boolean;
  readonly wasRunning: boolean;
}

export interface StartEmulatorsOptions {
  readonly service?: string;
  readonly manifestPath?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface StopEmulatorsOptions {
  readonly service?: string;
  readonly timeoutMs?: number;
}

export interface ListEmulatorProcessesOptions {
  readonly service?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface ListEmulatorProcessesResult {
  readonly running: readonly EmulatorProcessStatus[];
  readonly pruned: readonly string[];
}

export function emulatorServiceSlug(service: string): string {
  return (
    emulatorText(service)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "emulator"
  );
}

function pidsDir(root: string): string {
  return path.join(path.resolve(root), EMULATE_STATE_DIR, "pids");
}

function logsDir(root: string): string {
  return path.join(path.resolve(root), EMULATE_STATE_DIR, "logs");
}

function pidFileFor(root: string, service: string): string {
  return path.join(pidsDir(root), `${emulatorServiceSlug(service)}.json`);
}

function logFileFor(root: string, service: string): string {
  return path.join(logsDir(root), `${emulatorServiceSlug(service)}.log`);
}

export function parseEmulatorStartCommand(raw: string): ParsedEmulatorCommand | undefined {
  const parsed = parseCommandString(emulatorSource(raw));
  return parsed === undefined ? undefined : emulatorValue(parsed) as ParsedEmulatorCommand;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return emulatorName(code) === "EPERM";
  }
}

function sendSignal(pid: number, rawSignal: NodeJS.Signals): void {
  const signal = emulatorText(rawSignal) as NodeJS.Signals;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to signaling the PID directly if it is not a process group leader.
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function terminatePid(pid: number, timeoutMs = DEFAULT_STOP_TIMEOUT_MS): Promise<void> {
  if (!isPidAlive(pid)) return;
  sendSignal(pid, "SIGTERM");
  const deadline = Date.now() + Math.max(200, timeoutMs);
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await sleep(40);
  }
  if (isPidAlive(pid)) {
    sendSignal(pid, "SIGKILL");
    const killDeadline = Date.now() + 1_000;
    while (Date.now() < killDeadline) {
      if (!isPidAlive(pid)) return;
      await sleep(30);
    }
  }
}

function probeTcpPort(port: number, host = "127.0.0.1", timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function probeReadiness(
  port: number | undefined,
  healthPath: string | undefined,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  if (port === undefined) return true;
  if (healthPath) {
    const plainHealthPath = emulatorText(healthPath);
    const normalized = plainHealthPath.startsWith("/") ? plainHealthPath : `/${plainHealthPath}`;
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}${normalized}`, {
        method: "GET",
        signal: AbortSignal.timeout(500),
      });
      return res.status >= 200 && res.status < 400;
    } catch {
      return false;
    }
  }
  return probeTcpPort(port);
}

export function emulatorUrlForEntry(entry: Pick<EmulatorEntry, "kind" | "port">): string | undefined {
  if (entry.port === undefined) return undefined;
  if (emulatorName(entry.kind) === "ws") return `ws://127.0.0.1:${entry.port}`;
  if (emulatorName(entry.kind) === "grpc") return `grpc://127.0.0.1:${entry.port}`;
  return `http://127.0.0.1:${entry.port}`;
}

function readLogTail(logPath: string, maxChars = 800): string {
  try {
    const raw = emulatorSource(fs.readFileSync(logPath, "utf8")).trim();
    return raw.length > maxChars ? raw.slice(-maxChars) : raw;
  } catch {
    return "";
  }
}

function readProcessRecord(filePath: string): ManagedEmulatorProcess | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const parsed = emulatorValue(JSON.parse(emulatorSource(fs.readFileSync(filePath, "utf8")))) as Record<string, unknown>;
    if (
      typeof parsed.service !== "string"
      || typeof parsed.pid !== "number"
      || typeof parsed.startCommand !== "string"
      || typeof parsed.baseUrlEnv !== "string"
      || typeof parsed.logFile !== "string"
      || typeof parsed.startedAt !== "string"
    ) {
      return undefined;
    }
    return {
      service: parsed.service,
      pid: parsed.pid,
      startCommand: parsed.startCommand,
      baseUrlEnv: parsed.baseUrlEnv,
      ...(typeof parsed.port === "number" ? { port: parsed.port } : {}),
      ...(typeof parsed.healthPath === "string" ? { healthPath: parsed.healthPath } : {}),
      ...(typeof parsed.url === "string" ? { url: parsed.url } : {}),
      logFile: parsed.logFile,
      startedAt: parsed.startedAt,
    };
  } catch {
    return undefined;
  }
}

function loadAllRecords(root: string): Array<{ readonly filePath: string; readonly record: ManagedEmulatorProcess }> {
  const dir = pidsDir(root);
  if (!fs.existsSync(dir)) return [];
  const items: Array<{ readonly filePath: string; readonly record: ManagedEmulatorProcess }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !emulatorText(entry.name).endsWith(".json")) continue;
    const filePath = path.join(dir, entry.name);
    const record = readProcessRecord(filePath);
    if (record) items.push({ filePath, record });
  }
  return items.sort((a, b) => emulatorText(a.record.service).localeCompare(emulatorText(b.record.service)));
}

async function startSingleEmulator(
  resolvedRoot: string,
  rawEntry: EmulatorEntry,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<StartedEmulatorProcess> {
  const entry = emulatorValue(rawEntry) as EmulatorEntry;
  if (!entry.startCommand) {
    throw new Error(`Emulator "${entry.service}" has no startCommand configured in emulators/manifest.json`);
  }
  const pidPath = pidFileFor(resolvedRoot, entry.service);
  const existing = readProcessRecord(pidPath);
  if (existing && isPidAlive(existing.pid)) {
    const healthy = await probeReadiness(existing.port, existing.healthPath, fetchImpl);
    return { ...existing, running: true, healthy, alreadyRunning: true };
  }
  if (existing) {
    fs.rmSync(pidPath, { force: true });
  }

  const parsed = parseEmulatorStartCommand(entry.startCommand);
  if (!parsed) {
    throw new Error(`Emulator "${entry.service}" has an invalid startCommand: ${entry.startCommand}`);
  }

  fs.mkdirSync(pidsDir(resolvedRoot), { recursive: true });
  fs.mkdirSync(logsDir(resolvedRoot), { recursive: true });
  const logAbs = logFileFor(resolvedRoot, entry.service);
  const logRel = path.relative(resolvedRoot, logAbs).split(path.sep).join("/");
  const logFd = fs.openSync(logAbs, "a");

  let child;
  try {
    child = spawn(parsed.command, [...parsed.args], {
      cwd: resolvedRoot,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        ...(entry.port !== undefined ? { PORT: String(entry.port) } : {}),
        ...parsed.env,
      },
    });
  } finally {
    fs.closeSync(logFd);
  }

  let spawnError: Error | undefined;
  let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  child.once("error", (err) => { spawnError = err; });
  child.once("exit", (code, signal) => { exited = { code, signal }; });

  const pid = child.pid;
  if (!pid) {
    await sleep(20);
    throw new Error(
      `Failed to spawn emulator "${entry.service}": ${spawnError?.message ?? "no PID assigned"}`,
    );
  }

  const deadline = Date.now() + Math.max(200, timeoutMs);
  let ready = false;

  if (entry.port !== undefined) {
    while (Date.now() < deadline) {
      if (spawnError) break;
      if (exited) break;
      if (await probeReadiness(entry.port, entry.healthPath, fetchImpl)) {
        ready = true;
        break;
      }
      await sleep(50);
    }
  } else {
    await sleep(Math.min(120, Math.max(40, timeoutMs)));
    ready = !spawnError && !exited && isPidAlive(pid);
  }

  if (spawnError) {
    throw new Error(`Failed to spawn emulator "${entry.service}": ${spawnError.message}`);
  }
  if (exited) {
    const tail = readLogTail(logAbs);
    const detail = tail ? `\n${tail}` : "";
    throw new Error(
      `Emulator "${entry.service}" exited before becoming ready (code=${String(exited.code)}, signal=${String(exited.signal)})${detail}`,
    );
  }
  if (!ready) {
    await terminatePid(pid, 1_500);
    const tail = readLogTail(logAbs);
    const detail = tail ? `\n${tail}` : "";
    const target = entry.port !== undefined
      ? `127.0.0.1:${entry.port}${entry.healthPath ?? ""}`
      : "process startup";
    throw new Error(`Timed out after ${timeoutMs}ms waiting for emulator "${entry.service}" (${target})${detail}`);
  }

  child.unref();
  const url = emulatorUrlForEntry(entry);
  const record: ManagedEmulatorProcess = {
    service: entry.service,
    pid,
    startCommand: entry.startCommand,
    baseUrlEnv: entry.baseUrlEnv,
    ...(entry.port !== undefined ? { port: entry.port } : {}),
    ...(entry.healthPath ? { healthPath: entry.healthPath } : {}),
    ...(url ? { url } : {}),
    logFile: logRel,
    startedAt: new Date().toISOString(),
  };
  saveJsonAtomic(pidPath, record);
  return { ...record, running: true, healthy: true, alreadyRunning: false };
}

/** Start one named emulator or all emulators with `startCommand` in `emulators/manifest.json`. */
export async function startEmulators(
  root: string,
  options?: StartEmulatorsOptions,
): Promise<readonly StartedEmulatorProcess[]> {
  const resolvedRoot = path.resolve(emulatorText(root));
  const manifestPath = options?.manifestPath === undefined ? DEFAULT_MANIFEST_PATH : emulatorText(options.manifestPath);
  const manifest = emulatorValue(loadManifest(resolvedRoot, manifestPath)) as ReturnType<typeof loadManifest>;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const fetchImpl = options?.fetchImpl ?? fetch;

  let targets: readonly EmulatorEntry[];
  if (options?.service && emulatorText(options.service)) {
    const service = emulatorText(options.service);
    const entry = manifest.entries.find((e) => emulatorText(e.service) === service);
    if (!entry) {
      throw new Error(`Emulator "${service}" not found in ${manifestPath}`);
    }
    if (!entry.startCommand) {
      throw new Error(`Emulator "${service}" has no startCommand configured in ${manifestPath}`);
    }
    targets = [entry];
  } else {
    targets = manifest.entries.filter((e) => Boolean(e.startCommand));
    if (targets.length === 0) {
      throw new Error(`No emulators with startCommand configured in ${manifestPath}`);
    }
  }

  const started: StartedEmulatorProcess[] = [];
  for (const entry of targets) {
    started.push(await startSingleEmulator(resolvedRoot, entry, timeoutMs, fetchImpl));
  }
  return started;
}

/** Stop one named emulator or all tracked emulators under `.spec-cache/emulate/`. */
export async function stopEmulators(
  root: string,
  options?: StopEmulatorsOptions,
): Promise<readonly StoppedEmulatorProcess[]> {
  const resolvedRoot = path.resolve(emulatorText(root));
  const timeoutMs = options?.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;

  if (options?.service && emulatorText(options.service)) {
    const service = emulatorText(options.service);
    const pidPath = pidFileFor(resolvedRoot, service);
    const record = readProcessRecord(pidPath);
    if (!record) {
      return [{ service, stopped: false, wasRunning: false }];
    }
    const alive = isPidAlive(record.pid);
    if (alive) await terminatePid(record.pid, timeoutMs);
    fs.rmSync(pidPath, { force: true });
    return [{ service: record.service, pid: record.pid, stopped: true, wasRunning: alive }];
  }

  const all = loadAllRecords(resolvedRoot);
  const results: StoppedEmulatorProcess[] = [];
  for (const { filePath, record } of all) {
    const alive = isPidAlive(record.pid);
    if (alive) await terminatePid(record.pid, timeoutMs);
    fs.rmSync(filePath, { force: true });
    results.push({ service: record.service, pid: record.pid, stopped: true, wasRunning: alive });
  }
  return results;
}

/** List running tracked emulators, probing readiness and pruning dead PID records. */
export async function listEmulatorProcesses(
  root: string,
  options?: ListEmulatorProcessesOptions,
): Promise<ListEmulatorProcessesResult> {
  const resolvedRoot = path.resolve(emulatorText(root));
  const fetchImpl = options?.fetchImpl ?? fetch;
  const all = loadAllRecords(resolvedRoot);
  const running: EmulatorProcessStatus[] = [];
  const pruned: string[] = [];

  for (const { filePath, record } of all) {
    if (options?.service && emulatorText(record.service) !== emulatorText(options.service)) continue;
    if (!isPidAlive(record.pid)) {
      fs.rmSync(filePath, { force: true });
      pruned.push(record.service);
      continue;
    }
    const healthy = await probeReadiness(record.port, record.healthPath, fetchImpl);
    running.push({ ...record, running: true, healthy });
  }
  return { running, pruned };
}
