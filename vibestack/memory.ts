// How much a program may take at once, where something limits memory: a Linux cgroup with a memory.max, such as a
// remote box's run or a container. A program starts once the memory its cgroups have left covers what it is expected
// to take at its peak, beside what the programs already started are still expected to grow by. Expected peaks are
// learned from earlier runs of the same program, so a box that has more room runs more at once, and one that has less
// runs fewer, with no number to set. Where nothing limits memory (macOS, an unconstrained Linux), every lease is
// granted at once and nothing is written.
import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const GB = 1024 ** 3;
/** What a program no run has measured yet is expected to take at its peak. */
export const PRIOR_BYTES = 2.5 * GB;
const POLL_MS = 500;
const SAMPLE_MS = 1000;
const MAX_PEAK_ENTRIES = 512;
const ADMIT_LOCK_WAIT_MS = 20;
const ADMIT_LOCK_MAX_WAIT_MS = 2_000;

/** A cgroup level that limits memory: its directory and the smaller of its memory.max and memory.high. */
export interface Level { readonly dir: string; readonly limit: number }

/** A program admitted or waiting: who asked (`owner`), the program once it started (`pid`), and what it is expected to take. */
export interface LeaseRecord { readonly owner: number; readonly pid?: number; readonly key: string; readonly estimate: number }

const read = (file: string): string | undefined => { try { return fs.readFileSync(file, "utf8"); } catch { return undefined; } };

/** Write a file whole or not at all: to a file of its own beside it, then renamed into place. */
export function writeWhole(file: string, text: string | Uint8Array, options?: { mode?: number }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(temporary, text, options?.mode !== undefined ? { mode: options.mode } : undefined);
    if (options?.mode !== undefined) {
      try { fs.chmodSync(temporary, options.mode); } catch { /* ignore on platforms without POSIX modes */ }
    }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Whether a process with id `pid` is still running (`EPERM` counts as alive: another user's live process). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Take `file` as a lock held by this process, taking over one whose holder has ended; returns what releases it, or the
 * holder's process id when a running process holds it.
 */
export function tryLock(file: string): (() => void) | number {
  const holderOf = (lock: string) => { try { return parseInt(fs.readFileSync(lock, "utf8"), 10); } catch { return NaN; } };
  const releaseOwned = (ino?: bigint) => () => {
    try {
      if (ino !== undefined) {
        const cur = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (!cur || cur.ino !== ino) return;
      }
      fs.rmSync(file, { force: true });
    } catch { /* ignore */ }
  };
  let useOpenExcl = false;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (!useOpenExcl) {
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      try {
        fs.writeFileSync(tmp, `${process.pid}\n`);
        const ino = fs.lstatSync(tmp, { bigint: true }).ino;
        fs.linkSync(tmp, file);
        return releaseOwned(ino);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV") {
          useOpenExcl = true;
          continue;
        }
        if (code !== "EEXIST") throw e;
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    } else {
      try {
        const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        let ino: bigint | undefined;
        try {
          fs.writeSync(fd, `${process.pid}\n`);
          ino = fs.fstatSync(fd, { bigint: true }).ino;
        } finally {
          fs.closeSync(fd);
        }
        return releaseOwned(ino);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
    const holder = holderOf(file);
    if (isPidAlive(holder)) return holder;
    if (Number.isNaN(holder)) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      if (Date.now() - stat.mtimeMs < 2000) return process.pid;
    }
    const stale = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.stale`;
    try { fs.renameSync(file, stale); } catch { continue; }
    const moved = holderOf(stale);
    if (isPidAlive(moved)) {
      try { fs.linkSync(stale, file); } catch { /* taken again in the meantime */ }
      fs.rmSync(stale, { force: true });
      return moved;
    }
    fs.rmSync(stale, { force: true });
  }
  const finalHolder = holderOf(file);
  return isPidAlive(finalHolder) ? finalHolder : -1;
}

const stripTrailingSlash = (dir: string) => (dir.length > 1 ? dir.replace(/\/+$/, "") : dir);

/** Pure. The levels of the cgroup `/proc/self/cgroup` names that limit memory, innermost first; none outside cgroup v2. */
export function limitedLevels(selfCgroup: string, readFile: (file: string) => string | undefined, root = "/sys/fs/cgroup"): Level[] {
  const relative = /^0::(\/.*)$/m.exec(selfCgroup)?.[1];
  if (relative === undefined) return [];
  const normRoot = stripTrailingSlash(root);
  const start = stripTrailingSlash(path.join(normRoot, relative));
  const levels: Level[] = [];
  for (let dir = start; dir === normRoot || dir.startsWith(normRoot === "/" ? "/" : `${normRoot}/`); dir = path.dirname(dir)) {
    const limits = ["memory.max", "memory.high"].map((name) => Number(readFile(path.join(dir, name))?.trim())).filter(Number.isFinite);
    if (limits.length) levels.push({ dir, limit: Math.min(...limits) });
    if (dir === normRoot) break;
  }
  return levels;
}

/** Pure. What a cgroup holds that the kernel cannot take back: memory.current less its page cache, shared memory kept. */
export function workingSet(current: number, stat: string): number {
  const field = (name: string) => Number(new RegExp(`^${name} (\\d+)$`, "m").exec(stat)?.[1] ?? 0);
  return Math.max(0, current - field("file") + field("shmem"));
}

/** Pure. What a program that peaked at `peaks` before is expected to take: a fifth more, never past the limit; the prior when it never ran. */
export function estimateFor(learned: number | undefined, limit: number): number {
  return Math.min(limit, learned === undefined ? PRIOR_BYTES : learned * 1.2);
}

/** Pure. A program's learned peak after a run that peaked at `peak`: up at once, down a little at a time. */
export function learnedAfter(previous: number | undefined, peak: number): number {
  return Math.round(Math.max(peak, (previous ?? 0) * 0.85));
}

/**
 * Pure. Whether a program expected to take `estimate` may start: when nothing else admitted is running, always (so a
 * program that never fits still runs, alone); otherwise when the room left covers it, what the others are still
 * expected to grow by, and a margin.
 */
export function admits(estimate: number, room: number, owedByOthers: number, margin: number, othersRunning: boolean): boolean {
  return !othersRunning || estimate + owedByOthers + margin <= room;
}

/** Pure. Parse PPid and VmRSS (bytes) from `/proc/<pid>/status`. */
export function parseProcStatus(status: string): { ppid: number; rss: number } | undefined {
  const ppidMatch = /^PPid:\s+(\d+)/m.exec(status);
  if (!ppidMatch) return undefined;
  const rssMatch = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
  return { ppid: Number(ppidMatch[1]), rss: rssMatch ? Number(rssMatch[1]) * 1024 : 0 };
}

/** Every process's parent and resident memory, from /proc. */
function processTable(): Map<number, { ppid: number; rss: number }> {
  const table = new Map<number, { ppid: number; rss: number }>();
  let names: string[];
  try { names = fs.readdirSync("/proc"); } catch { return table; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const status = read(`/proc/${name}/status`);
    if (status) {
      const parsed = parseProcStatus(status);
      if (parsed) {
        table.set(Number(name), parsed);
        continue;
      }
    }
    const stat = read(`/proc/${name}/stat`);
    const statm = read(`/proc/${name}/statm`);
    if (!stat || !statm) continue;
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    table.set(Number(name), { ppid, rss: Number(statm.split(" ")[1]) * 4096 });
  }
  return table;
}

/** Pure. The resident memory of `pid` and everything under it. */
export function treeRss(pid: number, table: ReadonlyMap<number, { ppid: number; rss: number }>): number {
  const children = new Map<number, number[]>();
  for (const [child, info] of table) {
    const list = children.get(info.ppid);
    if (list) list.push(child);
    else children.set(info.ppid, [child]);
  }
  let total = 0;
  const visited = new Set<number>();
  const pending = [pid];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (visited.has(next)) continue;
    visited.add(next);
    total += table.get(next)?.rss ?? 0;
    const kids = children.get(next);
    if (kids) for (const child of kids) if (!visited.has(child)) pending.push(child);
  }
  return total;
}

/** Pure. Whether `ancestor` is `pid` or above it. */
export function descendsFrom(pid: number, ancestor: number, table: ReadonlyMap<number, { ppid: number; rss: number }>): boolean {
  for (let at: number | undefined = pid, hops = 0; at && hops < 512; at = table.get(at)?.ppid, hops++) if (at === ancestor) return true;
  return false;
}

/** Pure. Total remaining expected memory growth across other leases, deduplicating nested ancestor/descendant leases. */
export function sumOwed(
  others: readonly Pick<LeaseRecord, "pid" | "estimate">[],
  table: ReadonlyMap<number, { ppid: number; rss: number }>,
): number {
  const top = others.filter((lease, idx) => !lease.pid || !others.some((other, j) =>
    j !== idx
    && other.pid !== undefined
    && (other.pid === lease.pid ? j < idx : descendsFrom(lease.pid!, other.pid, table))));
  return top.reduce((sum, other) => sum + Math.max(0, other.estimate - (other.pid ? treeRss(other.pid, table) : 0)), 0);
}

interface Domain { readonly levels: readonly Level[]; readonly leases: string; readonly peaks: string }

let cachedDomain: Domain | null | undefined;
function domain(): Domain | null {
  if (cachedDomain !== undefined) return cachedDomain;
  const levels = process.platform === "linux" ? limitedLevels(read("/proc/self/cgroup") ?? "", read) : [];
  if (!levels.length) return (cachedDomain = null);
  const base = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "vibestack", "memory");
  const outermost = createHash("sha256").update(levels.at(-1)!.dir).digest("hex").slice(0, 16);
  return (cachedDomain = { levels, leases: path.join(base, "leases", outermost), peaks: path.join(base, "peaks.json") });
}

/** The memory left at the tightest of the domain's levels. */
function room(levels: readonly Level[]): number {
  return Math.min(...levels.map((level) => {
    const current = Number(read(path.join(level.dir, "memory.current"))?.trim());
    return Number.isFinite(current) ? level.limit - workingSet(current, read(path.join(level.dir, "memory.stat")) ?? "") : level.limit;
  }));
}

function readPeaks(file: string): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = Object.create(null) as Record<string, number>;
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v;
    }
    return out;
  } catch {
    return Object.create(null) as Record<string, number>;
  }
}

function liveLeases(dir: string): Array<LeaseRecord & { file: string }> {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((name) => name.endsWith(".json")).flatMap((name) => {
    const file = path.join(dir, name);
    try {
      const record = JSON.parse(fs.readFileSync(file, "utf8")) as LeaseRecord;
      if (isPidAlive(record.owner)) return [{ ...record, file }];
      fs.rmSync(file, { force: true });
    } catch { /* being written or removed */ }
    return [];
  });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      sub?.[Symbol.dispose]();
      resolve();
    }, ms);
    const sub = signal && addAbortListener(signal, () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function withAdmitLock<T>(dir: string, signal: AbortSignal | undefined, fn: () => T): Promise<T> {
  fs.mkdirSync(dir, { recursive: true });
  const lockFile = path.join(dir, ".admit.lock");
  const deadline = Date.now() + ADMIT_LOCK_MAX_WAIT_MS;
  let release: (() => void) | undefined;
  while (!signal?.aborted) {
    const taken = tryLock(lockFile);
    if (typeof taken === "function") {
      release = taken;
      break;
    }
    if (Date.now() >= deadline) break;
    await sleepAbortable(ADMIT_LOCK_WAIT_MS + Math.floor(Math.random() * 15), signal);
  }
  try {
    return fn();
  } finally {
    release?.();
  }
}

function sleepBrief(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writePeakLocked(peaksFile: string, key: string, peak: number) {
  fs.mkdirSync(path.dirname(peaksFile), { recursive: true });
  const lockFile = `${peaksFile}.lock`;
  let release: (() => void) | undefined;
  for (const delay of [0, 5, 10, 20, 40]) {
    if (delay > 0) sleepBrief(delay);
    const taken = tryLock(lockFile);
    if (typeof taken === "function") {
      release = taken;
      break;
    }
  }
  if (!release) return;
  try {
    const peaks = readPeaks(peaksFile);
    const updated: Record<string, number> = { ...peaks, [key]: learnedAfter(peaks[key], peak) };
    const keys = Object.keys(updated);
    if (keys.length > MAX_PEAK_ENTRIES) {
      for (const staleKey of keys.slice(0, keys.length - MAX_PEAK_ENTRIES)) {
        if (staleKey !== key) delete updated[staleKey];
      }
    }
    writeWhole(peaksFile, JSON.stringify(updated));
  } finally {
    release();
  }
}

/** Whether something limits this process's memory, so leases are taken at all. */
export const memoryLimited = (): boolean => domain() !== null;

/** Pure. The environment a turbo run's tasks start with where memory is limited: `preload` imported into each Node process. */
export function withPreload(env: NodeJS.ProcessEnv, preload: string): NodeJS.ProcessEnv {
  return { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${preload}`].filter(Boolean).join(" ") };
}

/** Removes the scheduler import appended by withPreload before the task launches its children. */
export function withoutPreload(options: string | undefined, preload: string): string | undefined {
  const own = `--import=${preload}`;
  if (options === own) return undefined;
  return options?.endsWith(` ${own}`) ? options.slice(0, -own.length - 1) : options;
}

/** Pure. The name a turbo task's memory is learned under: its package and script, as `pnpm run <script>` in its directory runs it. */
export function taskKey(cwd: string, argv: readonly string[], readFile = (file: string) => fs.readFileSync(file, "utf8")): string {
  let name = path.basename(cwd);
  try { name = (JSON.parse(readFile(path.join(cwd, "package.json"))) as { name?: string }).name ?? name; } catch { /* no manifest */ }
  const run = argv.indexOf("run");
  const script = argv.slice(run < 0 ? 2 : run + 1).find((arg) => !arg.startsWith("-")) ?? "";
  return `${name}#${script}`;
}

export interface Lease {
  /** Ties the lease to the program it admitted, whose memory it then measures. */
  track(pid: number | undefined): void;
  /** Ends the lease and learns the program's peak. */
  release(): void;
}

const GRANTED: Lease = { track() {}, release() {} };

/**
 * Waits until a program known as `key` may start where memory is limited, then holds its place until `release`.
 * Resolves at once where nothing limits memory, or when `signal` aborts.
 */
export async function lease(key: string, signal?: AbortSignal): Promise<Lease> {
  const where = domain();
  if (!where) return GRANTED;
  const limit = Math.min(...where.levels.map((level) => level.limit));
  const estimate = estimateFor(readPeaks(where.peaks)[key], limit);
  const margin = Math.max(512 * 1024 ** 2, limit * 0.05);
  const file = path.join(where.leases, `${process.pid}-${Math.random().toString(36).slice(2, 10)}.json`);
  let record: LeaseRecord = { owner: process.pid, key, estimate };
  for (;;) {
    if (signal?.aborted) return GRANTED;
    const admitted = await withAdmitLock(where.leases, signal, () => {
      if (signal?.aborted) return false;
      const table = processTable();
      const others = liveLeases(where.leases).filter((other) => other.file !== file && !(other.pid && descendsFrom(process.pid, other.pid, table)));
      const owed = sumOwed(others, table);
      if (!admits(estimate, room(where.levels), owed, margin, others.length > 0)) return false;
      writeWhole(file, JSON.stringify(record));
      return true;
    });
    if (signal?.aborted) {
      fs.rmSync(file, { force: true });
      return GRANTED;
    }
    if (admitted) break;
    await sleepAbortable(POLL_MS, signal);
  }
  let peak = 0;
  let sampler: NodeJS.Timeout | undefined;
  let released = false;
  return {
    track(pid) {
      if (!pid || released) return;
      if (sampler) clearInterval(sampler);
      record = { ...record, pid };
      writeWhole(file, JSON.stringify(record));
      const sample = () => { peak = Math.max(peak, treeRss(pid, processTable())); };
      sample();
      sampler = setInterval(sample, SAMPLE_MS);
      sampler.unref();
    },
    release() {
      if (released) return;
      released = true;
      if (sampler) clearInterval(sampler);
      fs.rmSync(file, { force: true });
      if (!peak) return;
      try {
        writePeakLocked(where.peaks, key, peak);
      } catch { /* a peak not learned is learned next time */ }
    },
  };
}
