import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { parseCommandString } from "../run.ts";
import { DEFAULT_MANIFEST_PATH, type EmulatorEntry, loadManifest } from "./registry.ts";
import { saveJsonAtomic } from "./server.ts";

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

function sanitizeServiceSlug(service: string): string {
  return (
    service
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
  return path.join(pidsDir(root), `${sanitizeServiceSlug(service)}.json`);
}

function logFileFor(root: string, service: string): string {
  return path.join(logsDir(root), `${sanitizeServiceSlug(service)}.log`);
}

export function parseEmulatorStartCommand(raw: string): ParsedEmulatorCommand | undefined {
  return parseCommandString(raw);
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function sendSignal(pid: number, signal: NodeJS.Signals): void {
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
    const normalized = healthPath.startsWith("/") ? healthPath : `/${healthPath}`;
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

function urlForEntry(entry: Pick<EmulatorEntry, "kind" | "port">): string | undefined {
  if (entry.port === undefined) return undefined;
  if (entry.kind === "ws") return `ws://127.0.0.1:${entry.port}`;
  if (entry.kind === "grpc") return `grpc://127.0.0.1:${entry.port}`;
  return `http://127.0.0.1:${entry.port}`;
}

function readLogTail(logPath: string, maxChars = 800): string {
  try {
    const raw = fs.readFileSync(logPath, "utf8").trim();
    return raw.length > maxChars ? raw.slice(-maxChars) : raw;
  } catch {
    return "";
  }
}

function readProcessRecord(filePath: string): ManagedEmulatorProcess | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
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
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const filePath = path.join(dir, entry.name);
    const record = readProcessRecord(filePath);
    if (record) items.push({ filePath, record });
  }
  return items.sort((a, b) => a.record.service.localeCompare(b.record.service));
}

/** True when a tracked process still matches the manifest entry it would be reused for. */
export function emulatorRecordMatchesEntry(
  record: Pick<ManagedEmulatorProcess, "startCommand" | "baseUrlEnv" | "port">,
  entry: Pick<EmulatorEntry, "startCommand" | "baseUrlEnv" | "port">,
): boolean {
  return (
    record.startCommand === entry.startCommand
    && record.baseUrlEnv === entry.baseUrlEnv
    && record.port === entry.port
  );
}

async function startSingleEmulator(
  resolvedRoot: string,
  entry: EmulatorEntry,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<StartedEmulatorProcess> {
  if (!entry.startCommand) {
    throw new Error(`Emulator "${entry.service}" has no startCommand configured in emulators/manifest.json`);
  }
  const pidPath = pidFileFor(resolvedRoot, entry.service);
  const existing = readProcessRecord(pidPath);
  if (existing && isPidAlive(existing.pid) && emulatorRecordMatchesEntry(existing, entry)) {
    const healthy = await probeReadiness(entry.port, entry.healthPath, fetchImpl);
    const url = urlForEntry(entry);
    return {
      ...existing,
      ...(entry.healthPath ? { healthPath: entry.healthPath } : {}),
      ...(url ? { url } : {}),
      running: true,
      healthy,
      alreadyRunning: true,
    };
  }
  if (existing) {
    if (isPidAlive(existing.pid)) await terminatePid(existing.pid, 1_500);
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
  const url = urlForEntry(entry);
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
  const resolvedRoot = path.resolve(root);
  const manifestPath = options?.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const manifest = loadManifest(resolvedRoot, manifestPath);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const fetchImpl = options?.fetchImpl ?? fetch;

  let targets: readonly EmulatorEntry[];
  if (options?.service) {
    const entry = manifest.entries.find((e) => e.service === options.service);
    if (!entry) {
      throw new Error(`Emulator "${options.service}" not found in ${manifestPath}`);
    }
    if (!entry.startCommand) {
      throw new Error(`Emulator "${options.service}" has no startCommand configured in ${manifestPath}`);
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
  const resolvedRoot = path.resolve(root);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;

  if (options?.service) {
    const pidPath = pidFileFor(resolvedRoot, options.service);
    const record = readProcessRecord(pidPath);
    if (!record) {
      return [{ service: options.service, stopped: false, wasRunning: false }];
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
  const resolvedRoot = path.resolve(root);
  const fetchImpl = options?.fetchImpl ?? fetch;
  const all = loadAllRecords(resolvedRoot);
  const running: EmulatorProcessStatus[] = [];
  const pruned: string[] = [];

  for (const { filePath, record } of all) {
    if (options?.service && record.service !== options.service) continue;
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
