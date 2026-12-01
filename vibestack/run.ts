// Shared bounded execution for the Quint, TypeScript, test and proof stages.
import { spawn, spawnSync, type ChildProcess, type StdioOptions } from "node:child_process";
import { addAbortListener } from "node:events";
import fs from "node:fs";
import type { Socket } from "node:net";
import os, { availableParallelism } from "node:os";
import path from "node:path";
import type { Job, Said } from "./simulator.ts";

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

/** The executable named `name` that the PATH finds first. */
export const onPath = (name: string) => (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  .flatMap((dir) => (WINDOWS ? [".exe", ".cmd", ""] : [""]).map((ext) => path.join(dir, name + ext))).find((file) => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  });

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
/** Write a file whole or not at all: to a file of its own beside it, then renamed into place. */
export function writeWhole(file: string, text: string | Uint8Array) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(temporary, text);
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * Take `file` as a lock held by this process, taking over one whose holder has ended; returns what releases it, or the
 * holder's process id when a running process holds it.
 */
export function tryLock(file: string): (() => void) | number {
  const alive = (pid: number) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  const holderOf = (lock: string) => { try { return parseInt(fs.readFileSync(lock, "utf8"), 10); } catch { return NaN; /* removed in the meantime */ } };
  for (let attempt = 0; ; attempt++) {
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      fs.writeFileSync(tmp, `${process.pid}\n`);
      fs.linkSync(tmp, file);
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    const holder = holderOf(file);
    if (alive(holder) || attempt) return holder;
    // A rename moves the stale lock away for one process only. One that moved the lock of a process that had just
    // taken over instead puts it back.
    const stale = `${file}.${process.pid}.stale`;
    try { fs.renameSync(file, stale); } catch { continue; }
    const moved = holderOf(stale);
    if (alive(moved)) {
      try { fs.linkSync(stale, file); } catch { /* taken again in the meantime */ }
      fs.rmSync(stale, { force: true });
      return moved;
    }
    fs.rmSync(stale, { force: true });
  }
}

/** Format stat fields that change whenever a file or link is written again. */
export const formatStamp = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

/** Installed files as they are: a reinstall writes them again, at a new inode, size or modification or change time, which a copy or an archive cannot set back. */
export const stamp = (files: string[]) => files.map((f) => formatStamp(fs.statSync(f, { bigint: true }))).join(" ");

/** An executable from the toolchain's dependencies, wherever npm put it: beside the tools, or in the project. */
export function findBin(cmd: string, root: string): string | undefined {
  // On Windows pnpm installs a `.cmd` shim beside the extensionless shell script, and only the shim runs there.
  const name = WINDOWS ? `${cmd}.cmd` : cmd;
  for (let dir of [path.join(import.meta.dirname, ".."), root]) {
    for (;;) {
      const candidate = path.join(dir, "node_modules/.bin", name);
      if (fs.existsSync(candidate)) return candidate;
      if (dir === path.dirname(dir)) break;
      dir = path.dirname(dir);
    }
  }
  return undefined;
}
export function bin(cmd: string, root: string): string {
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
  const table = ending.size ? processes() : [];
  for (const [child, name] of ending) signal(child, name, table);
};
process.once("exit", endAll);
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(name, () => { endAll(); process.kill(process.pid, name); });

function endsWithTheCheck(child: ChildProcess, name: NodeJS.Signals) {
  ending.set(child, name);
  for (const over of ["close", "error"] as const) child.once(over, () => ending.delete(child));
}

export function startAttached(exe: string, args: string[], cwd: string, stdio: StdioOptions = "inherit") {
  const child = spawn(exe, args, { cwd, stdio, detached: !WINDOWS });
  endsWithTheCheck(child, "SIGTERM");
  return child;
}

/** How many programs run at once; the others wait for one to end, higher priority first. */
type Priority = 0 | 1 | 2;
const SLOTS = availableParallelism();
let busy = 0;
const waiting: [Set<() => void>, Set<() => void>, Set<() => void>] = [new Set(), new Set(), new Set()];
const abortedTables = new WeakMap<AbortSignal, number[][]>();

function waitForSlot(signal: AbortSignal | undefined, priority: Priority): Promise<boolean> {
  const queue = waiting[priority];
  return new Promise((settle) => {
    const grant = () => {
      subscription?.[Symbol.dispose]();
      settle(true);
    };
    const subscription = signal && addAbortListener(signal, () => {
      if (queue.delete(grant)) settle(false);
    });
    queue.add(grant);
  });
}

function releaseSlot() {
  for (const queue of waiting) {
    for (const next of queue) {
      queue.delete(next);
      next();
      return;
    }
  }
  busy--;
}

/** What a program said: its exit status, all it wrote, and why it was stopped, if it was. */
export interface Outcome { status: number; stdout: string; stderr: string; stopped?: string }

/** Do `work` once fewer than SLOTS programs are running, unless `cancellation` comes first. */
async function inSlot(cancellation: AbortSignal | undefined, priority: Priority, work: () => Promise<Outcome>): Promise<Outcome> {
  const canceled = { status: -1, stdout: "", stderr: "", stopped: "proof work was canceled after simulation failed" };
  if (cancellation?.aborted) return canceled;
  if (busy < SLOTS) busy++;
  else if (!await waitForSlot(cancellation, priority)) return canceled;
  try {
    return cancellation?.aborted ? canceled : await work();
  } finally {
    releaseSlot();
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

/**
 * Run a program to the end, once fewer than SLOTS are running, and return what it wrote. One that cannot be started
 * is an error; one that writes too much, runs too long or is killed by a signal is stopped, and `stopped` says so.
 */
export function exec(exe: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv, input?: string, cancellation?: AbortSignal, priority: Priority = 1): Promise<Outcome> {
  return inSlot(cancellation, priority, () => new Promise((resolve, reject) => {
    // On Windows anything but an .exe (an npm .cmd shim, or a name on the PATH) needs a shell, which reads each argument quoted for cmd.exe.
    const shell = WINDOWS && !/\.exe$/i.test(exe);
    const quote = (a: string) => (shell && (a === "" || /[\s"&|<>^%()!,;=]/.test(a)) ? `"${a.replace(/"/g, '""')}"` : a);
    const child = spawn(quote(exe), args.map(quote), { cwd, env, shell, detached: !WINDOWS });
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

/**
 * A Node process that runs one job after another (simulator.ts), for the program it was started for, as that program was
 * when it loaded it: the same `owner`, the object that names one inventory of an installation (cache.ts), and the same
 * script, as its stamp was then, flags and environment. While it waits for a job it keeps nothing of the check's alive.
 * A job ends when the worker says how, or as stopped when the worker ends first.
 */
interface Worker { child: ChildProcess; owner: object; key: string; ready: boolean; idleSince: number; queued?: Job; job?: { take: (stream: "stdout" | "stderr", chunk: string) => void; end: (status: number, by?: NodeJS.Signals | null, ended?: string) => void; fail: (error: Error) => void } }
const workers = new Set<Worker>();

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
 * Workers that wait for a job once the jobs stop coming, as between the checks of `watch`, each holding Quint's code and
 * heap, some 200 MB: the most recently used of them stay, and any other ends once it has waited `IDLE_GRACE`.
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

function startWorker(owner: object, key: string, script: string, flags: string[], env: NodeJS.ProcessEnv | undefined): Worker {
  if (workers.size >= SLOTS) {
    const idle = [...workers].find((w) => !w.job);
    if (idle) retire(idle);
  }
  const child = spawn(process.execPath, [...flags, script], { cwd: path.dirname(script), env, stdio: ["ignore", "pipe", "pipe", "ipc"], detached: !WINDOWS });
  endsWithTheCheck(child, "SIGKILL");
  const worker: Worker = { child, owner, key, ready: false, idleSince: performance.now() };
  workers.add(worker);
  for (const stream of ["stdout", "stderr"] as const) child[stream]!.setEncoding("utf8").on("data", (chunk: string) => worker.job?.take(stream, chunk));
  child.on("message", (said: Said) => {
    if ("ready" in said) {
      worker.ready = true;
      if (worker.queued) child.send(worker.queued);
      worker.queued = undefined;
    } else if ("stream" in said) worker.job?.take(said.stream, said.chunk);
    else worker.job?.end(said.status);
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

/**
 * Run `job` on a worker started from `script` for `owner`, once fewer than SLOTS programs are running, and return what it
 * wrote, as `exec` does for a program it starts. A worker that is stopped, or that ends during a job, is replaced by a
 * new one for the next job.
 */
export function serve(owner: object, script: string, flags: string[], env: NodeJS.ProcessEnv | undefined, job: Job, cancellation?: AbortSignal, priority: Priority = 1): Promise<Outcome> {
  return inSlot(cancellation, priority, () => new Promise((resolve, reject) => {
    const key = JSON.stringify([process.execPath, script, stamp([script]), flags, env ?? process.env]);
    const worker = [...workers].find((w) => !w.job && w.child.connected && w.owner === owner && w.key === key) ?? startWorker(owner, key, script, flags, env);
    const run = supervise(worker.child, path.basename(script, path.extname(script)), cancellation, () => workers.delete(worker), true);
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
    if (worker.ready) worker.child.send(job);
    else worker.queued = job;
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

/** What the proof stage needs installed. */
export const NEEDS_DAFNY = "the proof stage needs Dafny 4.11 on PATH or installed via `vibestack doctor --install-dafny`: https://github.com/dafny-lang/dafny/releases";

/** Run a tool from the toolchain, or Dafny, and return whether it succeeded and all it wrote. */
export async function run(cmd: string, args: string[], cwd: string, input?: string): Promise<{ ok: boolean; out: string; status: number; stderr: string }> {
  const exe = cmd === "dafny" ? (findDafny() ?? cmd) : bin(cmd, cwd);
  const r = await exec(exe, args, cwd, undefined, input).catch((e: Error) => {
    throw new Error(`${cmd} could not be run (${exe}): ${e.message}${cmd === "dafny" ? `; ${NEEDS_DAFNY}` : "; run pnpm install"}`);
  });
  return { ok: r.status === 0 && !r.stopped, out: `${r.stdout}${r.stderr}${r.stopped ? `\n${r.stopped}\n` : ""}`, status: r.status, stderr: r.stderr };
}
