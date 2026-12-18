// Shared bounded execution for the Quint, TypeScript, test and proof stages.
import { spawn, spawnSync, type ChildProcess, type StdioOptions } from "node:child_process";
import { addAbortListener } from "node:events";
import fs from "node:fs";
import type { Socket } from "node:net";
import os, { availableParallelism } from "node:os";
import path from "node:path";
import { isPidAlive, requestMemory, programKey, tryLock, writeWhole, type Lease } from "./memory.ts";
import type { Job, Said } from "./simulator.ts";

export { isPidAlive, tryLock, writeWhole };

// --- running tools -------------------------------------------------------------

const WINDOWS = process.platform === "win32";
/** The most output a tool may write before it is stopped. */
const OUTPUT_LIMIT = 1 << 28;
/**
 * How much processor time a tool and what it started may use, and how long it may run before a minute in which it uses
 * none stops it: long enough that only a tool that loops or hangs is stopped, however busy the machine is.
 */
const TOOL_TIMEOUT = 60 * 60 * 1000;
/** How often a running tool's processor time is read: each minute. */
const WATCH = 60 * 1000;
const ACCOUNTING_TIMEOUT = 5_000;

// eslint-disable-next-line no-control-regex
export function toolBinText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function toolBinSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const toolBinValueIdFields = new Set(["name", "cmd", "command"])
const toolBinValueSourceFields = new Set([])
export function toolBinValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (toolBinValueIdFields.has(field)) return toolBinText(value)
    if (toolBinValueSourceFields.has(field)) return toolBinSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(toolBinValue(item, depth + 1, seen, field))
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
      const clean = toolBinText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (toolBinValueIdFields.has(field) || toolBinValueSourceFields.has(field)) ? field : clean
      const cleaned = toolBinValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function toolBinName(value: unknown): string {
  return typeof value === "string" ? toolBinText(value) : ""
}

/** The executable named `name` that the PATH finds first. */
export const onPath = (rawName: string) => { const name = toolBinText(rawName); return (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  .flatMap((dir) => (WINDOWS ? [".exe", ".cmd", ""] : [""]).map((ext) => path.join(dir, name + ext))).find((file) => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  }); };

/** The managed Dafny 4.11 cache directory (`~/.cache/vibestack/dafny/4.11`). */
export const cachedDafnyDir = () => path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "vibestack", "dafny", "4.11");

/** Locate Dafny in the managed vibestack cache first (respecting XDG_CACHE_HOME), then on PATH, then default ~/.cache. */
export function findDafny(): string | undefined {
  const binName = WINDOWS ? "dafny.exe" : "dafny";
  const executable = (candidate: string) => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.statSync(candidate).isFile();
    } catch { return false; }
  };
  const managed = path.join(cachedDafnyDir(), binName);
  if (executable(managed)) return managed;
  const fromPath = onPath("dafny");
  if (fromPath) return fromPath;
  const fallback = path.join(os.homedir(), ".cache", "vibestack", "dafny", "4.11", binName);
  return fallback !== managed && executable(fallback) ? fallback : undefined;
}

export const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const checkoutPaths = new Map<string, RegExp>();
/**
 * What a tool printed, with each absolute path into `root`, as given or as resolved, written relative to it: the same
 * text in every checkout, so that a result remembered in one is the result another computes (cache.ts, `openCache`).
 */
export function relativeTo(root: string, text: string): string {
  let pattern = checkoutPaths.get(root);
  if (!pattern) {
    const spellings = [...new Set([path.resolve(root), fs.realpathSync(root)])].sort((a, b) => b.length - a.length);
    checkoutPaths.set(root, pattern = new RegExp(`(?<![\\w.@+\\\\/-])(?:${spellings.map(escapeRegex).join("|")})(?:[\\\\/]|(?![\\w.@+-]))`, "g"));
  }
  return text.replace(pattern, (at) => /[\\/]$/.test(at) ? "" : ".");
}
/** Format stat fields that change whenever a file or link is written again. */
export const formatStamp = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.mode & 0o700n}`;

/** Installed files as they are: a reinstall writes them again, at a new inode, size or modification or change time, which a copy or an archive cannot set back. */
export const stamp = (files: string[]) => files.map((f) => formatStamp(fs.statSync(f, { bigint: true }))).join(" ");

/** An executable from the toolchain's dependencies, wherever npm put it: beside the tools, or in the project. */
export function findBin(cmd: string, root: string): string | undefined {
  return localBin(cmd, path.join(import.meta.dirname, "..")) ?? localBin(cmd, root);
}

export function localBin(cmd: string, root: string): string | undefined {
  cmd = toolBinText(cmd);
  // On Windows pnpm installs a `.cmd` shim beside the extensionless shell script, and only the shim runs there.
  const name = WINDOWS ? `${cmd}.cmd` : cmd;
  for (let dir = root; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules/.bin", name);
    if (fs.existsSync(candidate)) return candidate;
    if (dir === path.dirname(dir)) return undefined;
  }
}
export function bin(cmd: string, root: string): string {
  cmd = toolBinText(cmd);
  const exe = findBin(cmd, root);
  if (exe) return exe;
  throw new Error(`${cmd} is not installed; run pnpm install`);
}

/** `[[days-]hours:]minutes:seconds` as seconds. */
const seconds = (time = "0") => { const [days, clock] = time.includes("-") ? time.split("-") : ["0", time]; return Number(days) * 86400 + clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0); };

/** Every process as its id, its parent's, its group's and the processor seconds it has used. */
const psArgs = ["-Ao", "pid=,ppid=,pgid=,time="];
const processTable = (output: string) => output.trim().split("\n").filter(Boolean).map((line) => {
  const [pid, parent, group, time] = line.trim().split(/\s+/);
  return [Number(pid), Number(parent), Number(group), seconds(time)];
});
function processes() {
  if (WINDOWS) return [];
  const snapshot = spawnSync("ps", psArgs, { encoding: "utf8", timeout: ACCOUNTING_TIMEOUT, killSignal: "SIGKILL" });
  return snapshot.status === 0 && !snapshot.error ? processTable(snapshot.stdout) : [];
}

async function readCounters(command: string, args: string[], stopSignal: AbortSignal) {
  if (stopSignal.aborted) return "";
  return new Promise<string>((resolve) => {
    let child: ChildProcess;
    try { child = spawn(command, args, { detached: !WINDOWS, stdio: ["ignore", "pipe", "pipe"] }); }
    catch { resolve(""); return; }
    endsWithTheCheck(child, "SIGKILL");
    const chunks: Buffer[] = [];
    let stdoutBytes = 0, stderrBytes = 0, finished = false;
    const finish = (value: string) => {
      if (finished) return;
      finished = true;
      cancellation[Symbol.dispose]();
      chunks.length = 0;
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(value);
    };
    const stop = () => {
      if (finished) return;
      finish("");
      signal(child, "SIGKILL");
      child.unref();
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (finished) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > 1 << 20) stop();
      else chunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (finished) return;
      stderrBytes += chunk.length;
      if (stderrBytes > 1 << 20) stop();
    });
    child.on("error", stop);
    child.once("close", (code) => finish(code === 0 ? Buffer.concat(chunks).toString("utf8") : ""));
    const cancellation = addAbortListener(stopSignal, stop);
  });
}

/** The processes in `table` that `child` started, itself included. */
function startedBy(child: ChildProcess, table: number[][]) {
  const started = new Set([child.pid]);
  const ordered = table.filter(([pid]) => pid === child.pid);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of table) {
      const [pid, parent] = row;
      if (!started.has(parent) || started.has(pid)) continue;
      started.add(pid);
      ordered.push(row);
      grew = true;
    }
  }
  return ordered;
}

const darwinCpu = `ObjC.import("Foundation");
ObjC.bindFunction("proc_pid_rusage", ["int", ["int", "int", "void *"]]);
ObjC.bindFunction("mach_timebase_info", ["int", ["void *"]]);
function run(pids) {
  const clock = $.NSMutableData.dataWithLength(8), usage = $.NSMutableData.dataWithLength(144);
  if ($.mach_timebase_info(clock.mutableBytes) !== 0) throw Error("mach_timebase_info failed");
  return [ObjC.unwrap(clock.base64EncodedStringWithOptions(0)), ...pids.map(pid =>
    $.proc_pid_rusage(Number(pid), 1, usage.mutableBytes) === 0 ? ObjC.unwrap(usage.base64EncodedStringWithOptions(0)) : "-"
  )].join("\\n");
}`;

let linuxTicksPerSecond: number | undefined;
async function cpuCounters(pids: number[], table: number[][], signal: AbortSignal) {
  const readings = new Map<number, number>();
  if (!pids.length) return readings;
  if (process.platform === "darwin") {
    const output = await readCounters("/usr/bin/osascript", ["-l", "JavaScript", "-e", darwinCpu, ...pids.map(String)], signal);
    const [first, ...rows] = output.trim().split("\n");
    const clock = Buffer.from(first, "base64");
    if (clock.length !== 8 || !clock.readUInt32LE(4) || rows.length !== pids.length) return readings;
    const secondsPerTick = clock.readUInt32LE(0) / clock.readUInt32LE(4) / 1e9;
    for (const [index, row] of rows.entries()) {
      const usage = Buffer.from(row, "base64");
      if (usage.length !== 144) continue;
      const own = usage.readBigUInt64LE(16) + usage.readBigUInt64LE(24);
      const reaped = usage.readBigUInt64LE(96) + usage.readBigUInt64LE(104);
      readings.set(pids[index], Number(own + reaped) * secondsPerTick);
    }
  } else if (process.platform === "linux") {
    if (linuxTicksPerSecond === undefined) {
      const rate = Number(await readCounters("getconf", ["CLK_TCK"], signal));
      if (!(rate > 0)) return readings;
      linuxTicksPerSecond = rate;
    }
    const rate = linuxTicksPerSecond;
    for (const pid of pids) {
      try {
        const stat = await fs.promises.readFile(`/proc/${pid}/stat`, { encoding: "utf8", signal });
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const ticks = fields.slice(11, 15).map(Number);
        if (ticks.length === 4 && ticks.every(Number.isFinite)) readings.set(pid, ticks.reduce((sum, n) => sum + n, 0) / rate);
      } catch { continue; }
    }
  } else {
    for (const [pid, , , time] of table) readings.set(pid, time);
  }
  return readings;
}

type CpuReading = { seconds: number; complete: true } | { seconds: number; complete: false; known: Map<number, number> };

export async function toolCpuSeconds(children: ChildProcess[], signal?: AbortSignal): Promise<(CpuReading | undefined)[]> {
  const deadline = AbortSignal.timeout(WATCH);
  const observation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const table = processTable(await readCounters("ps", psArgs, observation));
  const trees = children.map(child => {
    const leader = child.exitCode === null && child.signalCode === null ? child.pid : undefined;
    const rows = leader === undefined ? table.filter(([, , group]) => group === child.pid) : startedBy(child, table);
    return { leader, pids: rows.map(([pid]) => pid) };
  });
  const counters = await cpuCounters([...new Set(trees.flatMap(tree => tree.pids))], table, observation);
  return trees.map(({ leader, pids }) => {
    if (leader !== undefined && !counters.has(leader)) return undefined;
    const known = new Map<number, number>();
    let seconds = 0, lowerBound = 0;
    for (const pid of pids) {
      const used = counters.get(pid);
      if (used === undefined) continue;
      known.set(pid, used);
      seconds += used;
      lowerBound = Math.max(lowerBound, used);
    }
    if (!known.size) return undefined;
    if (leader !== undefined && known.size === pids.length) return { seconds, complete: true };
    return { seconds: lowerBound, complete: false, known };
  });
}

type CpuRetry = { confirm: () => Promise<CpuReading | undefined>; cleanupTable: () => number[][] };
type CpuWatcher = (reading: CpuReading | undefined, retry: CpuRetry) => Promise<void>;
const watched = new Map<ChildProcess, CpuWatcher>();
let watchTimer: NodeJS.Timeout | undefined;
let polling: AbortController | undefined;
function watchCpu(child: ChildProcess, check: CpuWatcher) {
  watched.set(child, check);
  watchTimer ??= setInterval(async () => {
    if (polling) return;
    const cycle = new AbortController();
    polling = cycle;
    try {
      const jobs = [...watched];
      const children = jobs.map(([job]) => job);
      const readings = WINDOWS ? [] : await toolCpuSeconds(children, cycle.signal);
      let confirmed: ReturnType<typeof toolCpuSeconds> | undefined;
      let table: ReturnType<typeof processes> | undefined;
      const cleanupTable = () => table ??= processes();
      await Promise.all(jobs.flatMap(([job, report], index) => watched.has(job) ? [report(readings[index], {
        confirm: async () => (await (confirmed ??= toolCpuSeconds(children, cycle.signal)))[index],
        cleanupTable,
      })] : []));
    } catch { /* ignore transient accounting failure */ } finally { polling = undefined; }
  }, WATCH);
  return () => {
    watched.delete(child);
    if (!watched.size) {
      polling?.abort();
      clearInterval(watchTimer);
      watchTimer = undefined;
    }
  };
}

/** Signal the process group of `child`, and of each process in `table` that it started: a browser leaves the group of the tool that started it. */
function signal(child: ChildProcess, name: NodeJS.Signals, table: number[][] = []) {
  const own = table.find(([pid]) => pid === process.pid)?.[2];
  const groups = new Set([child.pid, ...startedBy(child, table).flatMap(([, , group]) => group === own ? [] : [group])]);
  for (const group of groups) {
    try { if (!WINDOWS && group) process.kill(-group, name); else child.kill(name); } catch { /* already exited */ }
  }
}

/** How each tool still running is ended: an interrupted check ends them and what they started before it ends itself, and so does one that exits. A tool is asked to end, so that one that is a check ends its own tools; a shell command is killed. */
const ending = new Map<ChildProcess, NodeJS.Signals>();
const endAll = () => {
  polling?.abort();
  globalSlots.cleanup();
  const table = ending.size ? processes() : [];
  for (const [child, name] of ending) signal(child, name, table);
};
process.once("exit", endAll);
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(name, () => { endAll(); process.kill(process.pid, name); });

function endsWithTheCheck(child: ChildProcess, name: NodeJS.Signals) {
  ending.set(child, name);
  for (const over of ["close", "error"] as const) child.once(over, () => ending.delete(child));
}

export function startAttached(exe: string, args: string[], cwd: string, stdio: StdioOptions = "inherit", env?: NodeJS.ProcessEnv, endSignal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
  const child = spawn(exe, args, { cwd, env, stdio, detached: !WINDOWS });
  endsWithTheCheck(child, endSignal);
  return child;
}

export function stopAttached(child: ChildProcess): void {
  if (!ending.has(child) || !child.pid) return;
  const table = processes();
  if (child.exitCode !== null || child.signalCode !== null) {
    signal(child, "SIGKILL", table);
    return;
  }
  const finish = () => {
    clearTimeout(timer);
    child.off("exit", finish);
    signal(child, "SIGKILL", table);
  };
  const timer = setTimeout(finish, 5_000);
  child.once("exit", finish);
  signal(child, "SIGTERM", table);
}

/** How many programs run at once; the others wait for one to end, higher priority first. */
type Priority = 0 | 1 | 2;
export interface SlotOptions { global?: boolean; slots?: number; memoryKey?: string }
interface SlotWaiter { global: boolean; want: number; ready: () => boolean; grant: (owned: { count: number; slots: number[] }) => void }
const SLOTS = availableParallelism();
const LEAF_TOOLS = new Set(["dafny", "quint", "lsc", "vibelang", "tsc", "bombadil"]);
let busy = 0;
const waiting: [Set<SlotWaiter>, Set<SlotWaiter>, Set<SlotWaiter>] = [new Set(), new Set(), new Set()];
const abortedTables = new WeakMap<AbortSignal, number[][]>();

const globalSlots = (() => {
  const dirOf = () => path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "vibestack", "slots");
  const held = new Map<number, string>();
  let cursor = process.pid;
  let disabled = false;
  let watcher: fs.FSWatcher | undefined;
  let watchedDir: string | undefined;
  let watcherGraceTimer: NodeJS.Timeout | undefined;
  let pollTimer: NodeJS.Timeout | undefined;
  let wakeQueued = false;
  let wakeTimer: NodeJS.Timeout | undefined;
  let waiterFile: string | undefined;
  let foreignWaiters = false;
  let foreignWaitersDirty = true;
  let lastForeignScan = 0;
  let activeFile: string | undefined;
  let activeRefs = 0;
  const PERMANENT_ERRNOS = new Set(["EACCES", "EPERM", "EROFS", "ENOSPC", "ENOTDIR"]);
  const readLockPid = (file: string): { pid: number; fresh: boolean } | undefined => {
    try {
      const stat = fs.statSync(file);
      const raw = fs.readFileSync(file, "utf8").trim();
      const pid = raw ? parseInt(raw, 10) : NaN;
      return { pid, fresh: Date.now() - stat.mtimeMs < 2000 };
    } catch {
      return undefined;
    }
  };
  const openExclusive = (file: string): boolean | "EEXIST" | "ENOENT" => {
    try {
      const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      try { fs.writeSync(fd, `${process.pid}\n`); } finally { fs.closeSync(fd); }
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOENT") return code;
      if (!code || PERMANENT_ERRNOS.has(code)) disabled = true;
      return false;
    }
  };
  const claimSlotFile = (file: string): boolean => {
    let opened = openExclusive(file);
    if (opened === true) return true;
    if (opened === "ENOENT") {
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (!code || PERMANENT_ERRNOS.has(code)) disabled = true;
        return false;
      }
      opened = openExclusive(file);
      if (opened === true) return true;
    }
    if (opened !== "EEXIST") return false;
    const info = readLockPid(file);
    if (!info) return openExclusive(file) === true;
    if (Number.isNaN(info.pid)) {
      if (info.fresh) return false;
    } else if (info.pid === process.pid || isPidAlive(info.pid)) {
      return false;
    }
    const stale = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.stale`;
    try { fs.renameSync(file, stale); } catch { return false; }
    const moved = readLockPid(stale);
    if (moved && ((Number.isNaN(moved.pid) && moved.fresh) || isPidAlive(moved.pid))) {
      try { fs.linkSync(stale, file); } catch { /* taken again in the meantime */ }
      fs.rmSync(stale, { force: true });
      return false;
    }
    fs.rmSync(stale, { force: true });
    return openExclusive(file) === true;
  };
  const cancelWatchGrace = () => {
    if (watcherGraceTimer) { clearTimeout(watcherGraceTimer); watcherGraceTimer = undefined; }
  };
  const stopWatch = () => {
    cancelWatchGrace();
    if (watcher) { watcher.close(); watcher = undefined; watchedDir = undefined; }
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = undefined; }
    if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = undefined; wakeQueued = false; }
  };
  const scheduleStopWatch = () => {
    if (!watcher || watcherGraceTimer) return;
    watcherGraceTimer = setTimeout(() => {
      watcherGraceTimer = undefined;
      if (!held.size && !waiterFile) stopWatch();
    }, 2000);
    watcherGraceTimer.unref();
  };
  const scheduleWake = () => {
    if (wakeQueued) return;
    wakeQueued = true;
    const run = () => {
      wakeQueued = false;
      wakeTimer = undefined;
      pumpWaiters();
    };
    if (foreignWaiters) {
      wakeTimer = setTimeout(run, Math.floor(Math.random() * 12));
      wakeTimer.unref();
    } else {
      setImmediate(run);
    }
  };
  const ensureWatch = (dir: string) => {
    cancelWatchGrace();
    if (watcher && watchedDir === dir) return;
    stopWatch();
    try {
      fs.mkdirSync(dir, { recursive: true });
      watcher = fs.watch(dir, (_event, filename) => {
        const name = typeof filename === "string" ? filename : "";
        if (!name || name.startsWith("waiter-")) foreignWaitersDirty = true;
        if (!name || name.startsWith("slot-")) scheduleWake();
      });
      watcher.on("error", () => { stopWatch(); foreignWaitersDirty = true; });
      watcher.unref();
      watchedDir = dir;
      foreignWaitersDirty = true;
    } catch {
      stopWatch();
    }
  };
  const armFallback = () => {
    if (pollTimer || !waiterFile) return;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      pumpWaiters();
      if (waiterFile) armFallback();
    }, 150 + Math.floor(Math.random() * 150));
  };
  const hasForeignWaiter = (): boolean => {
    if (disabled) return false;
    const dir = dirOf();
    const now = Date.now();
    if (watcher && watchedDir === dir && !foreignWaitersDirty && (!foreignWaiters || now - lastForeignScan < 1000)) return foreignWaiters;
    if (!watcher && !foreignWaitersDirty && now - lastForeignScan < 250) return foreignWaiters;
    let found = false;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith("waiter-")) continue;
        const pid = parseInt(name.slice("waiter-".length), 10);
        if (pid === process.pid) continue;
        if (isPidAlive(pid)) { found = true; continue; }
        const full = path.join(dir, name);
        try {
          if (now - fs.statSync(full).mtimeMs >= 2000) fs.rmSync(full, { force: true });
        } catch { /* removed */ }
      }
    } catch { /* dir absent */ }
    foreignWaiters = found;
    foreignWaitersDirty = false;
    lastForeignScan = now;
    return found;
  };
  const tryAcquireOne = (): number | undefined => {
    if (disabled) return -1;
    const dir = dirOf();
    const limit = Math.max(1, SLOTS);
    const start = (cursor++ & 0x7fffffff) % limit;
    for (let k = 0; k < limit; k++) {
      const i = (start + k) % limit;
      if (held.has(i)) continue;
      const file = path.join(dir, `slot-${i}.lock`);
      if (claimSlotFile(file)) {
        held.set(i, file);
        ensureWatch(dir);
        return i;
      }
      if (disabled) return -1;
    }
    return undefined;
  };
  const releaseSlots = (slotIds: number[]) => {
    for (const id of slotIds) {
      const file = held.get(id);
      held.delete(id);
      if (file) try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    }
    if (!held.size && !waiterFile) scheduleStopWatch();
  };
  const updateWaiting = (isWaiting: boolean) => {
    if (disabled) return;
    if (isWaiting) {
      const dir = dirOf();
      if (!waiterFile) {
        const file = path.join(dir, `waiter-${process.pid}`);
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(file, `${process.pid}\n`);
          waiterFile = file;
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (!code || PERMANENT_ERRNOS.has(code)) disabled = true;
          scheduleWake();
          return;
        }
      }
      ensureWatch(dir);
      armFallback();
    } else {
      if (waiterFile) {
        try { fs.rmSync(waiterFile, { force: true }); } catch { /* ignore */ }
        waiterFile = undefined;
      }
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = undefined; }
      if (!held.size) scheduleStopWatch();
    }
  };
  const registerActive = () => {
    activeRefs++;
    if (activeRefs === 1) {
      const dir = dirOf();
      const file = path.join(dir, `active-${process.pid}`);
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, `${process.pid}\n`);
        activeFile = file;
      } catch { /* ignore */ }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--activeRefs <= 0) {
        activeRefs = 0;
        if (activeFile) {
          try { fs.rmSync(activeFile, { force: true }); } catch { /* ignore */ }
          activeFile = undefined;
        }
      }
    };
  };
  const activeCount = () => {
    const pids = new Set<number>([process.pid]);
    const dir = dirOf();
    const now = Date.now();
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith("active-")) {
          const pid = parseInt(name.slice("active-".length), 10);
          if (isPidAlive(pid)) pids.add(pid);
          else {
            const full = path.join(dir, name);
            try { if (now - fs.statSync(full).mtimeMs >= 2000) fs.rmSync(full, { force: true }); } catch { /* ignore */ }
          }
        } else if (name.startsWith("slot-") && name.endsWith(".lock")) {
          const info = readLockPid(path.join(dir, name));
          if (info && isPidAlive(info.pid)) pids.add(info.pid);
        }
      }
    } catch { /* dir absent */ }
    return Math.max(1, pids.size);
  };
  const cleanup = () => {
    stopWatch();
    for (const file of held.values()) try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    held.clear();
    if (waiterFile) { try { fs.rmSync(waiterFile, { force: true }); } catch { /* ignore */ } waiterFile = undefined; }
    if (activeFile) { try { fs.rmSync(activeFile, { force: true }); } catch { /* ignore */ } activeFile = undefined; }
    activeRefs = 0;
  };
  return { tryAcquireOne, releaseSlots, hasForeignWaiter, updateWaiting, registerActive, activeCount, cleanup };
})();

/** Register this process as an active check peer for cross-process concurrency scaling. */
export const registerActivePeer = () => globalSlots.registerActive();

/** How many live vibestack checks/tools are currently active on this machine (at least 1). */
export const activePeerCount = () => globalSlots.activeCount();

function hasGlobalWaiter(): boolean {
  for (const queue of waiting) for (const w of queue) if (w.global && w.ready()) return true;
  return false;
}

function totalWaiting(): number {
  return waiting[0].size + waiting[1].size + waiting[2].size;
}

function waitForSlot(signal: AbortSignal | undefined, priority: Priority, global: boolean, want: number, ready: () => boolean, claim: () => void): Promise<{ count: number; slots: number[] } | undefined> {
  const queue = waiting[priority];
  return new Promise((settle) => {
    const waiter: SlotWaiter = {
      global,
      want,
      ready,
      grant: (owned) => {
        claim();
        subscription?.[Symbol.dispose]();
        settle(owned);
      },
    };
    const subscription = signal && addAbortListener(signal, () => {
      if (queue.delete(waiter)) {
        if (global) globalSlots.updateWaiting(hasGlobalWaiter());
        settle(undefined);
      }
    });
    queue.add(waiter);
    if (global) globalSlots.updateWaiting(hasGlobalWaiter());
  });
}

function pumpWaiters() {
  const limit = Math.max(1, SLOTS);
  let globalFull = false;
  outer: while (busy < limit) {
    for (const queue of waiting) {
      for (const next of queue) {
        if (!next.ready()) continue;
        if (next.global) {
          if (globalFull) continue;
          const first = globalSlots.tryAcquireOne();
          if (first === undefined) { globalFull = true; continue; }
          queue.delete(next);
          busy++;
          const slots = first >= 0 ? [first] : [];
          let count = 1;
          const maxGrant = next.want > 1 && !globalSlots.hasForeignWaiter()
            ? Math.min(next.want, 1 + Math.max(0, limit - busy - totalWaiting()))
            : 1;
          while (count < maxGrant && busy < limit) {
            const extra = globalSlots.tryAcquireOne();
            if (extra === undefined) break;
            busy++;
            count++;
            if (extra >= 0) slots.push(extra);
          }
          next.grant({ count, slots });
          continue outer;
        }
        queue.delete(next);
        busy++;
        next.grant({ count: 1, slots: [] });
        continue outer;
      }
    }
    break;
  }
  globalSlots.updateWaiting(hasGlobalWaiter());
}

function releaseSlot(count: number, ownedSlots: number[]) {
  const limit = Math.max(1, SLOTS);
  if (ownedSlots.length > 0 && globalSlots.hasForeignWaiter()) {
    globalSlots.releaseSlots(ownedSlots);
    busy -= count;
    // Grant any local non-global waiters immediately; let global waiters compete fairly on next tick.
    outer: while (busy < limit) {
      for (const queue of waiting) {
        for (const next of queue) {
          if (!next.ready()) continue;
          if (next.global) continue;
          queue.delete(next);
          busy++;
          next.grant({ count: 1, slots: [] });
          continue outer;
        }
      }
      break;
    }
    if (hasGlobalWaiter()) setImmediate(pumpWaiters);
    else globalSlots.updateWaiting(false);
    return;
  }
  let remaining = count;
  let globalFull = false;
  outer: while (remaining > 0) {
    for (const queue of waiting) {
      for (const next of queue) {
        if (!next.ready()) continue;
        if (next.global) {
          if (ownedSlots.length > 0) {
            queue.delete(next);
            const otherWaiters = totalWaiting();
            const budget = next.want > 1 && !globalSlots.hasForeignWaiter()
              ? Math.max(1, Math.min(next.want, limit - (busy - remaining) - otherWaiters))
              : 1;
            const take = Math.min(budget, ownedSlots.length, remaining);
            const handed = ownedSlots.splice(0, take);
            remaining -= take;
            let granted = take;
            while (granted < budget && !globalFull && busy < limit) {
              const extra = globalSlots.tryAcquireOne();
              if (extra === undefined) { globalFull = true; break; }
              busy++;
              granted++;
              if (extra >= 0) handed.push(extra);
            }
            next.grant({ count: granted, slots: handed });
            continue outer;
          }
          if (globalFull) continue;
          const first = globalSlots.tryAcquireOne();
          if (first === undefined) { globalFull = true; continue; }
          queue.delete(next);
          const budget = next.want > 1 && !globalSlots.hasForeignWaiter()
            ? Math.max(1, Math.min(next.want, limit - (busy - remaining) - totalWaiting()))
            : 1;
          remaining--;
          const slots = first >= 0 ? [first] : [];
          let granted = 1;
          while (granted < budget && busy - remaining < limit) {
            const extra = globalSlots.tryAcquireOne();
            if (extra === undefined) { globalFull = true; break; }
            if (remaining > 0) remaining--;
            else busy++;
            granted++;
            if (extra >= 0) slots.push(extra);
          }
          next.grant({ count: granted, slots });
          continue outer;
        }
        if (ownedSlots.length > 0) globalSlots.releaseSlots([ownedSlots.pop()!]);
        queue.delete(next);
        remaining--;
        next.grant({ count: 1, slots: [] });
        continue outer;
      }
    }
    break;
  }
  if (ownedSlots.length > 0) globalSlots.releaseSlots(ownedSlots);
  busy -= remaining;
  if (busy < limit && totalWaiting() > 0) pumpWaiters();
  else globalSlots.updateWaiting(hasGlobalWaiter());
}

/** What a program said: its exit status, all it wrote, and why it was stopped, if it was. */
export interface Outcome { status: number; stdout: string; stderr: string; stopped?: string }

/** Do `work` once fewer than SLOTS programs are running, unless `cancellation` comes first. */
async function inSlot(cancellation: AbortSignal | undefined, priority: Priority, work: (granted: number) => Promise<Outcome | undefined>, options: SlotOptions, heavy: string | undefined, park: () => void): Promise<Outcome | undefined> {
  const canceled = { status: -1, stdout: "", stderr: "", stopped: "proof work was canceled after simulation failed" };
  if (cancellation?.aborted) return canceled;
  const limit = Math.max(1, SLOTS);
  const want = Math.max(1, Math.min(limit, options?.slots ?? 1));
  const wantGlobal = options?.global ?? false;
  const ready = () => heavy === undefined || (heavyJobs.get(heavy) ?? 0) < maxHeavy;
  const claim = () => { if (heavy !== undefined) heavyJobs.set(heavy, (heavyJobs.get(heavy) ?? 0) + 1); };
  let count = 0;
  let slots: number[] = [];
  if (busy < limit && ready()) {
    if (!wantGlobal) {
      count = 1;
      busy++;
    } else {
      const first = globalSlots.tryAcquireOne();
      if (first !== undefined) {
        count = 1;
        busy++;
        if (first >= 0) slots.push(first);
        const maxGrant = want > 1 && !globalSlots.hasForeignWaiter()
          ? Math.min(want, 1 + Math.max(0, limit - busy - totalWaiting()))
          : 1;
        while (count < maxGrant && busy < limit) {
          const extra = globalSlots.tryAcquireOne();
          if (extra === undefined) break;
          count++;
          busy++;
          if (extra >= 0) slots.push(extra);
        }
      }
    }
  }
  if (count > 0) claim();
  else {
    park();
    const acquired = await waitForSlot(cancellation, priority, wantGlobal, want, ready, claim);
    if (!acquired) return canceled;
    count = acquired.count;
    slots = acquired.slots;
  }
  try {
    return cancellation?.aborted ? canceled : await work(count);
  } finally {
    if (heavy !== undefined) {
      const active = heavyJobs.get(heavy)! - 1;
      if (active === 0) heavyJobs.delete(heavy);
      else heavyJobs.set(heavy, active);
    }
    releaseSlot(count, slots);
  }
}

/**
 * Watch `child` while it does one piece of work, and keep what it writes. Work that writes too much, runs too long or is
 * canceled is stopped: `child`'s group is killed and `end` called. Its processor time counts from when it started, or,
 * for a worker that did other work before (`serve`), from the first reading.
 */
function supervise(child: ChildProcess, name: string, cancellation: AbortSignal | undefined, end: () => void, fromFirstReading = false) {
  const started = Date.now();
  const output = { stdout: "", stderr: "" };
  let stopped: string | undefined;
  const stop = (why: string, table = processes()) => {
    stopped ??= `${name} ${why} and was stopped`;
    signal(child, "SIGKILL", table);
    end();
  };
  const unabort = cancellation && addAbortListener(cancellation, () => {
    let table = abortedTables.get(cancellation);
    if (!table) abortedTables.set(cancellation, table = processes());
    stop("was canceled after simulation failed", table);
  });
  const minutes = TOOL_TIMEOUT / 60_000;
  let base = fromFirstReading ? undefined : 0;
  const counted = (reading: CpuReading | undefined): CpuReading | undefined => reading && { ...reading, seconds: reading.seconds - (base ??= reading.seconds) };
  let lastComplete: { seconds: number; since: number } | undefined;
  let observedAt = started;
  const partialHigh = new Map<number, number>();
  const observe = (sample: CpuReading | undefined, now: number) => {
    if (!sample) return;
    if (sample.complete) {
      observedAt = now;
      partialHigh.clear();
    } else {
      for (const [pid, used] of sample.known) {
        const previous = partialHigh.get(pid);
        if (previous === undefined || used > previous) {
          partialHigh.set(pid, used);
          if (previous !== undefined) observedAt = now;
        }
      }
    }
  };
  const unwatch = watchCpu(child, async (reading, retry) => {
    const now = Date.now(), ran = now - started;
    const sample: CpuReading | undefined = WINDOWS ? { seconds: ran / 1000, complete: true } : counted(reading);
    observe(sample, now);
    if (!sample?.complete) lastComplete = undefined;
    else if (lastComplete?.seconds !== sample.seconds) lastComplete = { seconds: sample.seconds, since: now };
    const over = (sample?.seconds ?? 0) * 1000 > TOOL_TIMEOUT;
    const idle = ran > TOOL_TIMEOUT && lastComplete !== undefined && now - lastComplete.since >= WATCH;
    if (!over && !idle && now - observedAt <= TOOL_TIMEOUT) return;
    const confirmed = WINDOWS ? sample : counted(await retry.confirm());
    if (!watched.has(child)) return;
    observe(confirmed, Date.now());
    if (over && confirmed && confirmed.seconds * 1000 > TOOL_TIMEOUT) stop(`used more than ${minutes} minutes of processor time`, retry.cleanupTable());
    else if (idle && confirmed?.complete && confirmed.seconds === sample?.seconds) stop(`ran for more than ${minutes} minutes, the last minute without the processor,`, retry.cleanupTable());
    else if (Date.now() - observedAt > TOOL_TIMEOUT) stop(`had no complete processor accounting or measurable progress for ${minutes} minutes`, retry.cleanupTable());
  });
  const take = (stream: "stdout" | "stderr", chunk: string) => {
    if (output[stream].length > OUTPUT_LIMIT) return;
    output[stream] += chunk;
    if (output[stream].length > OUTPUT_LIMIT) stop(`wrote more than ${OUTPUT_LIMIT / 2 ** 20} MB of output`);
  };
  let watching = true;
  const close = () => {
    if (!watching) return;
    watching = false;
    unabort?.[Symbol.dispose]();
    unwatch();
  };
  const outcome = (status: number, by?: NodeJS.Signals | null, ended?: string): Outcome => {
    close();
    return { status, ...output, stopped: stopped ?? (by ? `${name} was killed by ${by} after ${Math.round((Date.now() - started) / 1000)} s` : ended && `${name} ${ended}`) };
  };
  return { take, close, outcome };
}

export function quoteCmdArg(a: string): string {
  if (/[\r\n\0]/.test(a)) throw new Error("command argument contains a control character that cannot be passed through cmd.exe");
  if (a === "") return '""';
  if (!/[\s"&|<>^%()!,;=]/.test(a)) return a;
  const escaped = a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped.replace(/%/g, '"^%"')}"`;
}

/**
 * Run a program to the end, once fewer than SLOTS are running, and return what it wrote. One that cannot be started
 * is an error; one that writes too much, runs too long or is killed by a signal is stopped, and `stopped` says so.
 */
export function exec(exe: string, args: string[] | ((slots: number) => string[]), cwd: string, env?: NodeJS.ProcessEnv, input?: string | Uint8Array, cancellation?: AbortSignal, priority: Priority = 1, slotOptions?: SlotOptions): Promise<Outcome> {
  const leaf = LEAF_TOOLS.has(path.basename(exe).replace(/\.(?:cmd|exe)$/i, "").toLowerCase());
  const options: SlotOptions = { global: slotOptions?.global ?? leaf, slots: slotOptions?.slots };
  const memKey = slotOptions?.memoryKey ?? memoryKey(exe, args);
  return withProgramCapacity(memKey, cancellation, priority, options, undefined, (held, granted) => new Promise((resolve, reject) => {
    const resolvedArgs = typeof args === "function" ? args(granted) : args;
    // On Windows anything but an .exe (an npm .cmd shim, or a name on the PATH) needs a shell, which reads each argument quoted for cmd.exe.
    const shell = WINDOWS && !/\.exe$/i.test(exe);
    const quote = (a: string) => (shell ? quoteCmdArg(a) : a);
    const child = spawn(quote(exe), resolvedArgs.map(quote), { cwd, env, shell, detached: !WINDOWS });
    held.track(child.pid);
    endsWithTheCheck(child, "SIGTERM");
    const run = supervise(child, path.basename(exe).replace(/\.cmd$/, ""), cancellation, () => {
      child.stdout.destroy();
      child.stderr.destroy();
    });
    for (const stream of ["stdout", "stderr"] as const) child[stream].setEncoding("utf8").on("data", (chunk: string) => run.take(stream, chunk));
    child.once("error", (error) => {
      run.close();
      reject(error);
    });
    child.once("exit", (_, by) => { if (by) signal(child, "SIGKILL"); });
    child.once("close", (code, by) => resolve(run.outcome(code ?? -1, by)));
    // A tool may exit before reading its input; its exit status still reports the failure.
    if (input !== undefined) { child.stdin.on("error", () => {}); child.stdin.end(input); }
  }));
}

async function withProgramCapacity(key: string, cancellation: AbortSignal | undefined, priority: Priority, slots: SlotOptions, heavy: string | undefined, start: (held: Lease, count: number) => Promise<Outcome>): Promise<Outcome> {
  const memory = requestMemory(key);
  try {
    for (;;) {
      const outcome = await inSlot(cancellation, priority, async (count) => {
        const held = memory.tryAcquire();
        if (!held) return undefined;
        try { return await start(held, count); } finally { held.release(); }
      }, slots, heavy, memory.park);
      if (outcome) return outcome;
      await memory.retry(cancellation);
    }
  } finally { memory.park(); }
}

/** What a program's memory is learned under: the project it runs for, the program and what it was asked to do. */
const memoryKey = (exe: string, args: string[] | ((slots: number) => string[])) => {
  const tool = path.basename(exe).replace(/\.(?:cmd|exe)$/i, "");
  const sub = typeof args === "function" ? "" : args.find((arg) => !arg.startsWith("-")) ?? "";
  return programKey(tool, sub ? path.basename(sub) : "");
};

/**
 * A Node process that runs one job after another (simulator.ts), for the program it was started for, as that program was
 * when it loaded it: the same `owner`, the object that names one inventory of an installation (cache.ts), and the same
 * script, as its stamp was then, flags and environment. While it waits for a job it keeps nothing of the check's alive.
 * A job ends when the worker says how, or as stopped when the worker ends first.
 */
interface Worker { child: ChildProcess; owner: object; key: string; ready: boolean; heavy: boolean; idleSince: number; queued?: Job; job?: { take: (stream: "stdout" | "stderr", chunk: string) => void; end: (status: number, by?: NodeJS.Signals | null, ended?: string) => void; fail: (error: Error) => void } }
const workers = new Set<Worker>();

const envKeyFor = (() => {
  const frozen = new WeakMap<NodeJS.ProcessEnv, string>();
  let snapshot: [string, string | undefined][] = [];
  let cachedBase = "";
  return (env: NodeJS.ProcessEnv | undefined): string => {
    if (env === undefined) {
      const entries = Object.entries(process.env);
      if (entries.length !== snapshot.length || entries.some(([k, v], i) => snapshot[i][0] !== k || snapshot[i][1] !== v)) {
        snapshot = entries;
        cachedBase = JSON.stringify(process.env);
      }
      return cachedBase;
    }
    if (Object.isFrozen(env)) {
      let cached = frozen.get(env);
      if (cached === undefined) frozen.set(env, cached = JSON.stringify(env));
      return cached;
    }
    return JSON.stringify(env);
  };
})();

const hold = ({ child }: Worker, held: boolean) => {
  for (const handle of [child, child.channel, child.stdout as Socket | null, child.stderr as Socket | null]) {
    if (held) handle?.ref();
    else handle?.unref();
  }
};
const retire = (worker: Worker) => {
  workers.delete(worker);
  signal(worker.child, "SIGKILL");
};
/**
 * Workers that wait for a job once the jobs stop coming, as while a check's later stages run, each holding Quint's code
 * and heap, some 200 MB: the most recently used of them stay, and any other ends once it has waited `IDLE_GRACE`. None
 * outlives the process of its check: `watch` runs each round's check in a process of its own, which a change to the
 * spec stops, so each round starts its workers again, at some 0.3 s of CPU each.
 */
const KEPT_IDLE = 2;
const IDLE_GRACE = 10_000;
let trimming: NodeJS.Timeout | undefined;
function trimIdle() {
  trimming = undefined;
  const idle = [...workers].filter((w) => !w.job).sort((a, b) => b.idleSince - a.idleSince).slice(KEPT_IDLE);
  for (const worker of idle) if (performance.now() - worker.idleSince >= IDLE_GRACE) retire(worker);
  if (idle.some((w) => workers.has(w))) trimming = setTimeout(trimIdle, IDLE_GRACE).unref();
}
process.on("beforeExit", () => {
  for (const worker of workers) {
    workers.delete(worker);
    worker.child.ref();
    if (worker.child.connected) worker.child.disconnect();
  }
});

function startWorker(owner: object, key: string, script: string, flags: string[], env: NodeJS.ProcessEnv | undefined, heavy: boolean): Worker {
  if (workers.size >= SLOTS) {
    const idle = [...workers].filter((w) => !w.job).sort((a, b) => (Number(a.heavy) - Number(b.heavy)) || (a.idleSince - b.idleSince))[0];
    if (idle) retire(idle);
  }
  const child = spawn(process.execPath, [...flags, script], { cwd: path.dirname(script), env, stdio: ["ignore", "pipe", "pipe", "ipc"], detached: !WINDOWS });
  endsWithTheCheck(child, "SIGKILL");
  const worker: Worker = { child, owner, key, ready: false, heavy, idleSince: performance.now() };
  workers.add(worker);
  for (const stream of ["stdout", "stderr"] as const) child[stream]!.setEncoding("utf8").on("data", (chunk: string) => worker.job?.take(stream, chunk));
  child.on("message", (said: Said) => {
    if ("ready" in said) {
      worker.ready = true;
      const queued = worker.queued;
      worker.queued = undefined;
      if (queued) {
        try { child.send(queued); } catch (error) { worker.job?.fail(error as Error); }
      }
    } else if ("stream" in said) worker.job?.take(said.stream, said.chunk);
    else {
      if (said.retire) retire(worker);
      worker.job?.end(said.status);
    }
  });
  child.on("error", (error) => {
    if (child.pid !== undefined) return;
    workers.delete(worker);
    worker.job?.fail(error);
  });
  child.once("close", (code, by) => {
    workers.delete(worker);
    worker.job?.end(code ?? -1, by, `ended during its job with exit code ${code}`);
  });
  return worker;
}

const maxHeavy = Math.min(SLOTS, Math.max(2, Math.min(4, Math.ceil(SLOTS / 2))));
const heavyJobs = new Map<string, number>();

/**
 * Run `job` on a worker started from `script` for `owner`, once fewer than SLOTS programs are running, and return what it
 * wrote, as `exec` does for a program it starts. A worker that is stopped, or that ends during a job, is replaced by a
 * new one for the next job.
 */
export async function serve(owner: object, script: string, flags: string[], env: NodeJS.ProcessEnv | undefined, job: Job, cancellation?: AbortSignal, priority: Priority = 1, scriptStamp?: string, memKey?: string): Promise<Outcome> {
  const key = `${JSON.stringify([process.execPath, script, scriptStamp ?? stamp([script]), flags])}\0${envKeyFor(env)}`;
  const wantsHeavy = job.args[0] !== "run";
  const workerMemKey = memKey ?? programKey(path.basename(script, path.extname(script)), job.args[0] ?? "");
  return withProgramCapacity(workerMemKey, cancellation, priority, { global: true, slots: 1 }, wantsHeavy ? key : undefined, (held) => new Promise<Outcome>((resolve, reject) => {
    let matched: Worker | undefined;
    for (const w of workers) {
      if (w.job || !w.child.connected || w.owner !== owner || w.key !== key) continue;
      if (w.heavy === wantsHeavy) {
        if (!matched || matched.heavy !== wantsHeavy || w.idleSince > matched.idleSince) matched = w;
      } else if (!matched || (matched.heavy !== wantsHeavy && w.idleSince > matched.idleSince)) {
        matched = w;
      }
    }
    const worker = matched ?? startWorker(owner, key, script, flags, env, wantsHeavy);
    if (wantsHeavy) worker.heavy = true;
    held.track(worker.child.pid);
    const run = supervise(worker.child, path.basename(script, path.extname(script)), cancellation, () => {
      workers.delete(worker);
      worker.child.stdout?.destroy();
      worker.child.stderr?.destroy();
    }, true);
    const settle = () => {
      worker.job = undefined;
      worker.idleSince = performance.now();
      hold(worker, false);
      trimming ??= setTimeout(trimIdle, IDLE_GRACE).unref();
    };
    worker.job = {
      take: run.take,
      end: (status, by, ended) => { settle(); resolve(run.outcome(status, by, ended)); },
      fail: (error) => { settle(); run.close(); reject(error); },
    };
    hold(worker, true);
    if (worker.ready) {
      try { worker.child.send(job); } catch (error) { worker.job?.fail(error as Error); }
    } else {
      worker.queued = job;
    }
  }));
}

/** A shell command in a process group of its own, so that stopping it stops what it started too; `stop` waits until it has closed. */
export function startGroup(command: string, cwd: string, env?: NodeJS.ProcessEnv) {
  const child = spawn(command, { cwd, env, shell: true, detached: !WINDOWS, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<void>((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    child.once("close", done);
    child.once("error", done);
  });
  endsWithTheCheck(child, "SIGKILL");
  const stop = async () => { signal(child, "SIGTERM", processes()); const timer = setTimeout(() => signal(child, "SIGKILL", processes()), 5000); await closed; clearTimeout(timer); };
  return { child, closed, stop };
}

export async function runDriver(
  root: string, name: string, command: string, cwd: string,
  check: (child: ReturnType<typeof startGroup>["child"]) => Promise<string | undefined>,
): Promise<string | undefined> {
  const outcome = await withProgramCapacity(programKey("driver", name, root), undefined, 1, { global: false }, "external-driver", async (held) => {
    const { child, stop } = startGroup(command, cwd);
    try {
      held.track(child.pid);
      const problem = await check(child);
      return { status: problem === undefined ? 0 : 1, stdout: "", stderr: problem ?? "" };
    } finally { await stop(); }
  });
  return outcome.status === 0 ? undefined : outcome.stderr;
}

/** What the proof stage needs installed. */
export const NEEDS_DAFNY = "the proof stage needs Dafny 4.11 on PATH or installed via `pnpm exec vibestack doctor --install-dafny`: https://github.com/dafny-lang/dafny/releases";

/** Run a tool from the toolchain, or Dafny, and return whether it succeeded and all it wrote. */
export async function run(cmd: string, args: string[], cwd: string, input?: string): Promise<{ ok: boolean; out: string; status: number; stderr: string }> {
  const exe = cmd === "dafny" ? (findDafny() ?? cmd) : bin(cmd, cwd);
  const r = await exec(exe, args, cwd, undefined, input, undefined, 1, { global: LEAF_TOOLS.has(cmd) }).catch((e: Error) => {
    throw new Error(`${cmd} could not be run (${exe}): ${e.message}${cmd === "dafny" ? `; ${NEEDS_DAFNY}` : "; run pnpm install"}`);
  });
  return { ok: r.status === 0 && !r.stopped, out: `${r.stdout}${r.stderr}${r.stopped ? `\n${r.stopped}\n` : ""}`, status: r.status, stderr: r.stderr };
}

export interface ParsedCommand {
  readonly command: string;
  readonly args: string[];
  readonly env: Record<string, string>;
}

const LEADING_ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** Split a configured command string into `{ command, args, env }`, extracting leading `KEY=VALUE` assignments without invoking a shell. */
export function parseCommandString(command: string): ParsedCommand | undefined {
  const tokens: Array<{ readonly value: string; readonly quotedBeforeEq: boolean }> = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let inToken = false;
  let sawEq = false;
  let quotedBeforeEq = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === "'" || ch === '"') {
      if (!sawEq) quotedBeforeEq = true;
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push({ value: current, quotedBeforeEq });
        current = "";
        inToken = false;
        sawEq = false;
        quotedBeforeEq = false;
      }
    } else {
      if (ch === "=") sawEq = true;
      current += ch;
      inToken = true;
    }
  }
  if (inToken) tokens.push({ value: current, quotedBeforeEq });
  if (tokens.length === 0) return undefined;

  const env: Record<string, string> = {};
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok.quotedBeforeEq) break;
    const match = LEADING_ENV_ASSIGN_RE.exec(tok.value);
    if (!match) break;
    env[match[1]!] = match[2]!;
    idx += 1;
  }
  if (idx >= tokens.length) return undefined;
  return {
    command: tokens[idx]!.value,
    args: tokens.slice(idx + 1).map((t) => t.value),
    env,
  };
}
