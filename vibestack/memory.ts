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
import { workingSet } from "./remote/project.ts";

export { workingSet };

const GB = 1024 ** 3;
/** What a program no run has measured yet is expected to take at its peak. */
// eslint-disable-next-line no-control-regex
export function memoryText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

export function memorySource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "")
}

export function memoryValue(value: unknown): unknown {
  if (typeof value === "string") return memoryText(value)
  if (Array.isArray(value)) return value.map((item) => memoryValue(item))
  if (typeof value === "object" && value !== null) {
    const plain: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) plain[memoryText(key)] = memoryValue(item)
    return plain
  }
  return value
}

export function memoryName(value: unknown): string {
  return typeof value === "string" ? memoryText(value) : ""
}

export const PRIOR_BYTES = 2.5 * GB;
const SAMPLE_MS = 1000;
const MAX_PEAK_ENTRIES = 512;
const ADMIT_LOCK_WAIT_MS = 20;
const ADMIT_LOCK_STALE_MS = 30_000;

/** A cgroup level that limits memory: its directory and the smaller of its memory.max and memory.high. */
export interface Level { readonly dir: string; readonly limit: number }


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
  const relative = /^0::(\/.*)$/m.exec(memorySource(selfCgroup))?.[1];
  root = memoryText(root);
  if (relative === undefined) return [];
  const normRoot = stripTrailingSlash(root);
  const start = stripTrailingSlash(path.join(normRoot, relative));
  const levels: Level[] = [];
  for (let dir = start; dir === normRoot || dir.startsWith(normRoot === "/" ? "/" : `${normRoot}/`); dir = path.dirname(dir)) {
    const limit = limitOf(dir, readFile);
    if (limit !== undefined) levels.push({ dir, limit });
    if (dir === normRoot) break;
  }
  return levels;
}

/** Pure. The smaller of a cgroup's memory.max and memory.high, or none where both are "max" or missing. */
export function limitOf(dir: string, readFile: (file: string) => string | undefined): number | undefined {
  const limits = ["memory.max", "memory.high"].map((name) => {
    const raw = readFile(path.join(memoryText(dir), name));
    const cleaned = raw === undefined ? "" : memoryText(raw);
    // Missing, empty or "max" means no limit, never a hard zero limit.
    return cleaned === "" || cleaned === "max" ? NaN : Number(cleaned);
  }).filter(Number.isFinite);
  return limits.length ? Math.min(...limits) : undefined;
}


/** Pure. What a program that peaked at `peaks` before is expected to take: a fifth more, never past the limit; the prior when it never ran. */
export function estimateFor(learned: number | undefined, limit: number): number {
  return Math.min(limit, learned === undefined ? PRIOR_BYTES : learned * 1.2);
}

/** Pure. A program's learned peak after a run that peaked at `peak`: up at once, down a little at a time. */
export function learnedAfter(previous: number | undefined, peak: number): number {
  return Math.round(Math.max(peak, (previous ?? 0) * 0.85));
}

interface ProcStatus { ppid: number; rss: number; swap: number }

/** Pure. Parse the parent PID, resident bytes and swapped bytes from `/proc/<pid>/status`. */
export function parseProcStatus(status: string): ProcStatus | undefined {
  status = memorySource(status);
  const ppidMatch = /^PPid:\s+(\d+)/m.exec(status);
  if (!ppidMatch) return undefined;
  const rss = Number(/^VmRSS:\s+(\d+)\s+kB/m.exec(status)?.[1] ?? 0) * 1024;
  const swap = Number(/^VmSwap:\s+(\d+)\s+kB/m.exec(status)?.[1] ?? 0) * 1024;
  return { ppid: Number(ppidMatch[1]), rss, swap };
}

/** Every process's parent and memory, from /proc. */
function processTable(): Map<number, ProcStatus> {
  const table = new Map<number, ProcStatus>();
  let names: string[];
  try { names = fs.readdirSync("/proc"); } catch { return table; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const parsed = parseProcStatus(read(`/proc/${name}/status`) ?? "");
    if (parsed) table.set(Number(name), parsed);
  }
  return table;
}

/** Pure. Resident bytes for admission, and the task's resident and swapped bytes for peak learning, from one sample. */
function sumTree(pid: number, leased: ReadonlySet<number>, visit: (pid: number) => { rss: number; swap: number; children: readonly number[] }) {
  let resident = 0;
  let own = 0;
  const visited = new Set<number>();
  const pending = [{ pid, own: true }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (visited.has(next.pid)) continue;
    visited.add(next.pid);
    const { rss, swap, children } = visit(next.pid);
    resident += rss;
    if (next.own) own += rss + swap;
    for (const child of children) pending.push({ pid: child, own: next.own && !leased.has(child) });
  }
  return { resident, own };
}

/** Pure. The memory of `pid` and everything under it. */
export function treeMemory(pid: number, table: ReadonlyMap<number, ProcStatus>, leased: ReadonlySet<number>) {
  const children = new Map<number, number[]>();
  for (const [child, info] of table) {
    const list = children.get(info.ppid);
    if (list) list.push(child);
    else children.set(info.ppid, [child]);
  }
  return sumTree(pid, leased, (next) => {
    const status = table.get(next);
    return { rss: status?.rss ?? 0, swap: status?.swap ?? 0, children: children.get(next) ?? [] };
  });
}

/**
 * Pure. The memory of `pid` and everything under it, read only along its tree: each process's children from
 * `/proc/<pid>/task/<tid>/children`.
 */
export function subtreeMemory(pid: number, readFile: (file: string) => string | undefined, list: (dir: string) => string[] | undefined, leased: ReadonlySet<number>) {
  return sumTree(pid, leased, (next) => {
    const status = parseProcStatus(readFile(`/proc/${next}/status`) ?? "");
    if (!status) return { rss: 0, swap: 0, children: [] };
    const children = (list(`/proc/${next}/task`) ?? []).flatMap((tid) =>
      (readFile(`/proc/${next}/task/${tid}/children`) ?? "").trim().split(/\s+/).filter(Boolean).map(Number));
    return { rss: status.rss, swap: status.swap, children };
  });
}

const listDir = (dir: string): string[] | undefined => { try { return fs.readdirSync(dir); } catch { return undefined; } };

/** Whether the kernel lists each thread's children, so a tree is read along itself rather than from every process. */
const LISTS_CHILDREN = process.platform === "linux" && read(`/proc/self/task/${process.pid}/children`) !== undefined;

/** What `pid`'s tree holds now. */
const measureTree = (pid: number, leased: ReadonlySet<number>) =>
  LISTS_CHILDREN ? subtreeMemory(pid, read, listDir, leased) : treeMemory(pid, processTable(), leased);

/** Pure. A process's start time, in clock ticks since boot, from its `/proc/<pid>/stat`; with the boot, it names one process for good. */
export function startTimeOf(stat: string | undefined): string | undefined {
  if (!stat) return undefined;
  stat = memorySource(stat);
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
}

/** The process and every process above it. */
function chainOf(pid: number): number[] {
  const chain: number[] = [];
  for (let at = pid, hops = 0; at > 0 && hops < 512; hops++) {
    chain.push(at);
    const parent = parseProcStatus(read(`/proc/${at}/status`) ?? "")?.ppid;
    if (!parent) break;
    at = parent;
  }
  return chain;
}

const BOOT = (read("/proc/sys/kernel/random/boot_id") ?? "").trim();

/**
 * A program admitted or asking, as every other program that asks sees it. `owner` took it, and `started` and `boot` name
 * that process so a reused process id is not mistaken for it; `chain` is the owner and every process above it, so a
 * lease whose program is above another's owner holds that lease within it; `cgroup` is the owner's innermost limiting
 * cgroup. A lease `waiting` is not admitted yet, and `seen` says when it last asked. Once its program started, `pid` is
 * that program, `rss` what its tree holds resident now, and `peak` what it held at most outside separately leased trees.
 */
export interface LeaseRecord {
  readonly owner: number;
  readonly started: string;
  readonly boot: string;
  readonly key: string;
  readonly estimate: number;
  readonly cgroup: string;
  readonly chain: readonly number[];
  readonly since: number;
  readonly waiting?: true;
  readonly seen?: number;
  readonly pid?: number;
  readonly rss?: number;
  readonly peak?: number;
}

/** A lease asking for room: its estimate, its owner's chain, when it first asked and its file, which breaks ties in that order. */
export interface Asking { readonly estimate: number; readonly chain: readonly number[]; readonly since: number; readonly file: string }

/** A waiting lease that has not asked again for this long has stopped asking: its owner is stuck or about to end. */
export const STALE_WAITER_MS = 10_000;

/** Pure. The margin kept free at a level: a twentieth of its limit, at least half a gigabyte. */
export const marginAt = (limit: number) => Math.max(512 * 1024 ** 2, limit * 0.05);

/**
 * Pure. Whether `me` may start now, beside `leases` (mine among them or not), given what each of my limiting cgroup
 * levels has left (`room`, innermost first).
 *
 * A lease whose program holds another lease within its tree (a turbo task whose `vibestack check` asks for each program)
 * is accounted by those leases, the finer ones, and one whose only leases within wait is not growing. A lease above me is
 * mine to be within. Every other admitted lease is expected to grow by what it was estimated beyond what its tree holds.
 *
 * Programs ask in turn, level by level. A program inside admitted ones (a test's own run inside a turbo task) asks
 * before every program that is not, since what is admitted cannot finish without it; among each kind the one that
 * asked first goes first. At a level where nothing admitted runs and no one is ahead of me,
 * I fit, whatever I am expected to take, so a program that never fits still runs once it is alone. At every other level
 * the room left must cover me, what the leases there may still grow by, the first program ahead of me there inside
 * admitted ones and the first that is not (so a large program is not passed over forever), and the margin. Another
 * run's leases count only at the levels it shares with mine, such as the slice every run on a box sits in.
 */
export function admitsNow(me: Asking, leases: readonly (LeaseRecord & { file: string })[], levels: readonly (Level & { room: number })[], now: number): boolean {
  const others = leases.filter((lease) => lease.file !== me.file && !(lease.pid !== undefined && me.chain.includes(lease.pid)));
  const within = (outer: LeaseRecord & { file: string }) => outer.pid !== undefined
    && leases.some((inner) => inner.file !== outer.file && inner.file !== me.file && inner.chain.includes(outer.pid!));
  const running = others.filter((lease) => !lease.waiting && !within(lease));
  const admitted = new Set(leases.flatMap((lease) => (!lease.waiting && lease.pid !== undefined ? [lease.pid] : [])));
  const inside = (asking: Asking) => asking.chain.some((pid) => admitted.has(pid));
  const turn = (a: Asking, b: Asking) => Number(inside(b)) - Number(inside(a)) || a.since - b.since || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  const ahead = others
    .filter((lease) => lease.waiting && now - (lease.seen ?? lease.since) < STALE_WAITER_MS && turn(lease, me) < 0)
    .sort(turn);
  const under = (lease: LeaseRecord, level: Level) => lease.cgroup === level.dir || lease.cgroup.startsWith(`${level.dir}/`);
  return levels.every((level) => {
    const there = running.filter((lease) => under(lease, level));
    const heads = [true, false].flatMap((kind) => ahead.find((lease) => inside(lease) === kind && under(lease, level)) ?? []);
    if (!there.length && !heads.length) return true;
    const owed = there.reduce((sum, lease) => sum + Math.max(0, lease.estimate - (lease.rss ?? 0)), 0);
    const kept = heads.reduce((sum, lease) => sum + lease.estimate, 0);
    return me.estimate + owed + kept + marginAt(level.limit) <= level.room;
  });
}

/** Pure. How long a waiting lease sleeps before asking again: longer the more wait, so many waiters do not crowd /proc and the lease files. */
export const pollDelay = (waiting: number) => Math.min(5_000, 500 + 50 * waiting);

interface Domain { readonly levels: readonly Level[]; readonly leases: string; readonly peaks: string }

/** The variable that says where learned peaks and leases are kept, which a turbo task's preload sets from its address. */
export const MEMORY_DIR = "VIBESTACK_MEMORY_DIR";

/** Where learned peaks and leases are kept: `VIBESTACK_MEMORY_DIR`, or vibestack's part of the cache. */
export const memoryDir = (): string =>
  process.env[MEMORY_DIR] || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "vibestack", "memory");

let cachedDomain: Domain | null | undefined;
function domain(): Domain | null {
  if (cachedDomain !== undefined) return cachedDomain;
  const levels = process.platform === "linux" ? limitedLevels(read("/proc/self/cgroup") ?? "", read) : [];
  if (!levels.length) return (cachedDomain = null);
  const base = memoryDir();
  const boot = `boot-${createHash("sha256").update(BOOT).digest("hex").slice(0, 12)}`;
  // Leases live only as long as the boot that took them. Those of an earlier boot, or of a template this box started
  // from, are gone with their processes; a directory untouched for a day is one, whoever else shares this one.
  for (const name of listDir(path.join(base, "leases")) ?? []) {
    const dir = path.join(base, "leases", name);
    if (name !== boot && Date.now() - (fs.statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? 0) > 86_400_000) fs.rmSync(dir, { recursive: true, force: true });
  }
  // Processes in another pid namespace, a container sharing this directory, are not this one's to count or judge.
  let namespace = "";
  try { namespace = fs.readlinkSync("/proc/self/ns/pid"); } catch { /* one namespace */ }
  const outermost = createHash("sha256").update(`${levels.at(-1)!.dir}\0${namespace}`).digest("hex").slice(0, 16);
  return (cachedDomain = { levels, leases: path.join(base, "leases", boot, outermost), peaks: path.join(base, "peaks.json") });
}

/** A level as it is now: its limit, which a box raises as other runs end, and what it has left below it. */
function levelNow(level: Level): Level & { room: number } {
  const limit = limitOf(level.dir, read) ?? level.limit;
  const current = Number(read(path.join(level.dir, "memory.current"))?.trim());
  return { dir: level.dir, limit, room: Number.isFinite(current) ? limit - workingSet(current, read(path.join(level.dir, "memory.stat")) ?? "") : limit };
}

/** Whether the process a lease names is the one that took it. */
const holds = (record: LeaseRecord) =>
  record.boot === BOOT && record.started !== undefined && startTimeOf(read(`/proc/${record.owner}/stat`)) === record.started;

/** The leases whose owners still run; those of ended owners are removed, and the peak their program reached is learned. */
function liveLeases(where: Domain): Array<LeaseRecord & { file: string }> {
  return (listDir(where.leases) ?? []).filter((name) => name.endsWith(".json")).flatMap((name) => {
    const file = path.join(where.leases, name);
    let record: LeaseRecord;
    try { record = JSON.parse(fs.readFileSync(file, "utf8")) as LeaseRecord; } catch { return []; }
    if (record && typeof record === "object" && Array.isArray(record.chain) && holds(record)) return [{ ...record, file }];
    fs.rmSync(file, { force: true });
    // An owner killed with its program never released; what its program reached is still worth learning.
    if (record?.peak && record.key) try { writePeakLocked(where.peaks, record.key, record.peak); } catch { /* learned next time */ }
    return [];
  });
}

/** Whether something limits this process's memory, so leases are taken at all. */
export const memoryLimited = (): boolean => domain() !== null;

/** Pure. The environment a turbo run's tasks start with where memory is limited: `preload` imported into each task's first Node process. */
export function withPreload(env: NodeJS.ProcessEnv, preload: string): NodeJS.ProcessEnv {
  return { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${preload}`].filter(Boolean).join(" ") };
}

/** Pure. `NODE_OPTIONS` without the import of the module at `url`, so the processes a task starts do not load it again. */
export function withoutPreload(options: string | undefined, url: string): string | undefined {
  const path = (specifier: string) => { try { return new URL(specifier).pathname; } catch { return specifier; } };
  // Only the preload's own import goes: every other option stays as written, its quoting and spacing too.
  const kept = (options ?? "").replace(/(^|\s+)--import=(\S+)(?=\s|$)/g, (whole, _space: string, specifier: string) => path(specifier) === path(url) ? "" : whole).trim();
  return kept || undefined;
}

/** Where a directory in no repository is: one place for all of them, as a scratch project's directory is new each time. */
const LOOSE = "~";

/** Pure. A word of a key: a script, subcommand or file name, and nothing else (inline code, a message), which would make every run's key new. */
const keyWord = (word: string) => (/^[\w@.:+/-]{1,80}$/.test(word) ? word : "");

/**
 * Pure. Where `dir` is: the repository it belongs to, named by its main checkout so that every worktree of it is the
 * same repository, and its path within its own checkout. Directories in no repository are one place.
 */
export function placeOf(dir: string, readFile: (file: string) => string | undefined, exists: (file: string) => boolean): { repo: string; within: string } {
  for (let at = dir; ; at = path.dirname(at)) {
    const dotGit = path.join(at, ".git");
    if (exists(dotGit)) {
      const gitdir = /^gitdir:\s*(.+)$/m.exec(readFile(dotGit) ?? "")?.[1]?.trim();
      const linked = gitdir ? path.resolve(at, gitdir) : undefined;
      const common = linked ? path.resolve(linked, readFile(path.join(linked, "commondir"))?.trim() || ".") : undefined;
      const repo = common ? (path.basename(common) === ".git" ? path.dirname(common) : common) : at;
      return { repo, within: path.relative(at, dir) || "." };
    }
    if (path.dirname(at) === at) return { repo: LOOSE, within: "." };
  }
}

const places = new Map<string, { repo: string; within: string }>();
const placeHere = (dir: string) => places.get(dir) ?? places.set(dir, placeOf(dir, read, fs.existsSync)).get(dir)!;

/** Pure. The name a turbo task's memory is learned under: its place and its script, as `pnpm run <script>` there runs it. */
export function taskKey(place: { repo: string; within: string }, argv: readonly string[]): string {
  const run = argv.indexOf("run");
  const script = argv.slice(run < 0 ? 2 : run + 1).find((arg) => !arg.startsWith("-")) ?? "";
  return `${place.repo}:${place.within}#${keyWord(script)}`;
}

/** The name a turbo task running in `cwd` is learned under. */
export const taskKeyHere = (cwd: string, argv: readonly string[]) => taskKey(placeHere(cwd), argv);

/** The name a program is learned under: the place it is run for (the check's own directory by default), the program and what it is asked to do. */
export function programKey(tool: string, sub: string, dir = process.cwd()): string {
  const place = placeHere(dir);
  return [`${place.repo}:${place.within}`, keyWord(tool), keyWord(sub)].filter(Boolean).join(" ");
}

export interface Lease {
  /** Ties the lease to the program it admitted, whose memory it then measures. */
  track(pid: number | undefined): void;
  /** Ends the lease and learns the program's peak. */
  release(): void;
}

const GRANTED: Lease = { track() {}, release() {} };

/** A lease this process holds on a started program, with what it measured. */
interface Holding { readonly file: string; record: LeaseRecord; peak: number; written: number }
const holdings = new Set<Holding>();
let sampler: NodeJS.Timeout | undefined;

/** The programs admitted and tracked under leases in `dir`. */
function leasedPrograms(dir: string): ReadonlySet<number> {
  const programs = new Set<number>();
  for (const name of listDir(dir) ?? []) {
    if (!name.endsWith(".json")) continue;
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as LeaseRecord;
      if (!record?.waiting && record?.pid !== undefined && holds(record)) programs.add(record.pid);
    } catch { /* invalid or removed lease */ }
  }
  return programs;
}

/**
 * Measures one program's tree, and writes what it holds where the others read it when that moved or a while passed. Its
 * peak includes swap and excludes programs admitted under their own leases.
 */
function sample(holding: Holding, leased: ReadonlySet<number>) {
  if (holding.record.pid === undefined) return;
  const { resident: rss, own } = measureTree(holding.record.pid, leased);
  holding.peak = Math.max(holding.peak, own);
  const now = Date.now();
  const change = Math.max(Math.abs(rss - (holding.record.rss ?? 0)), holding.peak - (holding.record.peak ?? 0));
  if (change < 64 * 1024 ** 2 && now - holding.written < 5_000) return;
  const record = { ...holding.record, rss, peak: holding.peak };
  try {
    writeWhole(holding.file, JSON.stringify(record));
    holding.record = record;
    holding.written = now;
  } catch { /* try again next second */ }
}

/** Samples every lease this process holds, reading the lease files at most once. */
function sampleAll(dir: string) {
  const leased = leasedPrograms(dir);
  for (const held of holdings) sample(held, leased);
}

/**
 * Waits until a program known as `key` may start where memory is limited, then holds its place until `release`.
 * Resolves at once where nothing limits memory, or when `signal` aborts.
 */
export async function lease(key: string, signal?: AbortSignal): Promise<Lease> {
  const request = requestMemory(key);
  try {
    while (!signal?.aborted) {
      const held = request.tryAcquire();
      if (held) return held;
      await request.retry(signal);
    }
    return GRANTED;
  } finally {
    request.park();
  }
}

interface MemoryRequest {
  tryAcquire(): Lease | undefined;
  park(): void;
  retry(signal?: AbortSignal): Promise<void>;
}

const UNLIMITED: MemoryRequest = { tryAcquire: () => GRANTED, park() {}, async retry() {} };

/** One place in memory admission order, advertised only while the program can start. */
export function requestMemory(key: string): MemoryRequest {
  const where = domain();
  if (!where) return UNLIMITED;
  const learned = readPeaks(where.peaks)[key];
  const file = path.join(where.leases, `${process.pid}-${Math.random().toString(36).slice(2, 10)}.json`);
  const since = Date.now();
  const chain = chainOf(process.pid);
  let record: LeaseRecord = {
    owner: process.pid, started: startTimeOf(read(`/proc/${process.pid}/stat`)) ?? "", boot: BOOT, key,
    estimate: estimateFor(learned, Math.min(...where.levels.map((level) => level.limit))),
    cgroup: where.levels[0]!.dir, chain, since, waiting: true, seen: since,
  };
  let advertised = false;
  let retryMs = ADMIT_LOCK_WAIT_MS;
  return {
    tryAcquire() {
      const unlock = tryAdmitLock(where.leases);
      if (!unlock) {
        retryMs = ADMIT_LOCK_WAIT_MS + Math.floor(Math.random() * 15);
        return undefined;
      }
      try {
        const now = Date.now();
        const leases = liveLeases(where);
        const levels = where.levels.map(levelNow);
        const estimate = estimateFor(learned, Math.min(...levels.map((level) => level.limit)));
        if (!admitsNow({ estimate, chain, since, file }, leases, levels, now)) {
          record = { ...record, estimate, seen: now };
          writeWhole(file, JSON.stringify(record));
          advertised = true;
          retryMs = pollDelay(leases.filter((other) => other.waiting).length);
          return undefined;
        }
        const { waiting: _, seen: __, ...admitted } = record;
        const granted = { ...admitted, estimate };
        writeWhole(file, JSON.stringify(granted));
        advertised = false;
        return holdLease(where, file, granted);
      } finally { unlock(); }
    },
    park() {
      if (advertised) fs.rmSync(file, { force: true });
      advertised = false;
    },
    retry: (signal) => sleepAbortable(retryMs, signal),
  };
}

function holdLease(where: Domain, file: string, record: LeaseRecord): Lease {
  const holding: Holding = { file, record, peak: 0, written: Date.now() };
  let released = false;
  return {
    track(pid) {
      if (!pid || released) return;
      holding.record = { ...holding.record, pid };
      holding.written = 0;
      holdings.add(holding);
      sample(holding, leasedPrograms(where.leases));
      sampler ??= setInterval(sampleAll, SAMPLE_MS, where.leases).unref();
    },
    release() {
      if (released) return;
      released = true;
      holdings.delete(holding);
      if (!holdings.size && sampler) { clearInterval(sampler); sampler = undefined; }
      fs.rmSync(file, { force: true });
      if (!holding.peak) return;
      try { writePeakLocked(where.peaks, record.key, holding.peak); } catch { /* a peak not learned is learned next time */ }
    },
  };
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

function tryAdmitLock(dir: string): (() => void) | undefined {
  fs.mkdirSync(dir, { recursive: true });
  const lockFile = path.join(dir, ".admit.lock");
  const held = fs.statSync(lockFile, { throwIfNoEntry: false });
  if (held && Date.now() - held.mtimeMs > ADMIT_LOCK_STALE_MS) fs.rmSync(lockFile, { force: true });
  const taken = tryLock(lockFile);
  return typeof taken === "function" ? taken : undefined;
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
    const learned = learnedAfter(peaks[key], peak);
    delete peaks[key];
    const updated: Record<string, number> = { ...peaks, [key]: learned };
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
