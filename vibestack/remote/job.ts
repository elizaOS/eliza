// A run on the box is a job: it outlives every ssh link and every client, and
// ends by its Lifetime (judge), by cancel, or when a newer start replaces it
// or moves its worktree to other files. Its frames are kept in a journal on
// disk, so a reconnect, a late attach and a collect after the owner exited all
// read the same record. Box side.
//
// Layout under ~/.vibestack/runs:
//   <runId>/job.json      JobState, written by the relay that starts the job, then by its owner
//   <runId>/journal       every frame the job sent, numbered as on the wire
//   <runId>/stop          why the owner was asked to stop (cancelled, superseded, moved)
//   <runId>/moved         the worktree was moved to other files after this job took its own
//   by-job/<JobKey>       the runId of the job a start with that key joins
// and beside it:
//   ~/.vibestack/state/<key>/at.json   the files a box worktree holds, and the jobs that run on them
//   ~/.vibestack/stopped/<runId>       why a job the box stopped and forgot is gone, for a client that comes back for it
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withLock, writeAtomically as writeFileAtomically } from "./lock.ts";
import { encode, LEASE_MS, type FromBox, type JobKey, type JobPhase, type Sha, type StayOn } from "./wire.ts";

/** How a job ends when nobody ends it. Derived from `watch`. */
// eslint-disable-next-line no-control-regex
export function jobText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

const JOB_FIELDS = new Set(["kind", "s", "boot", "phase", "job", "client"]);

export function jobValue(value: unknown, seen: WeakMap<object, unknown> = new WeakMap(), field?: string): unknown {
  // Keys read however they are spelled; only the identifier fields above
  // are canonicalised as values, every other string round-trips verbatim
  // (whitespace, line breaks, ZWNJ/ZWJ included). Non-plain values pass
  // through, cycles/shared references stay shared via the memo, colliding
  // keys keep the first value, and __proto__ lands as an own property.
  if (typeof value === "string") return field !== undefined && JOB_FIELDS.has(field) ? jobText(value) : value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return seen.get(value);
    const items: unknown[] = [];
    seen.set(value, items);
    for (const item of value) items.push(jobValue(item, seen, field));
    return items;
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return seen.get(value);
    const plain: Record<string, unknown> = {};
    seen.set(value, plain);
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const name = jobText(key);
      if (Object.hasOwn(plain, name)) continue;
      Object.defineProperty(plain, name, { value: jobValue(item, seen, name), enumerable: true, writable: true, configurable: true });
    }
    return plain;
  }
  return value;
}

export function jobName(value: unknown): string {
  return typeof value === "string" ? jobText(value) : ""
}

export type Lifetime =
  /** A check, build or test: its value is its result. Client silence never stops it. */
  | { readonly kind: "result"; readonly ceilingMs: number; readonly stallMs: number }
  /** A dev server: its value is being reachable. It outlives a silent client by `orphanMs`. */
  | { readonly kind: "service"; readonly orphanMs: number };

/** Everything `judge` reads, from the owner's counters. */
export interface JobClock {
  readonly startedAt: number;
  /** When the command was started; null while the box still prepares for it. */
  readonly commandAt: number | null;
  /** The last time any client of the job was heard from, or its link closed. */
  readonly lastClientAt: number;
  /** The last time the job's own processes wrote output or had used enough CPU (`stallCpuMs`); now, while it has none. */
  readonly lastProgressAt: number;
  /** A client acknowledged the job: from then on, the user's commands may run. */
  readonly confirmed: boolean;
  /** A client's link carries the job now. */
  readonly linked: boolean;
  /** The job waits for something only a client can give it: this worktree's files. */
  readonly needsClient: boolean;
  /** The command's processes listen on a TCP port. */
  readonly listening: boolean;
}

/**
 * `orphaned`: no client confirmed the job, or a dev server's client stayed away. `unclaimed`: it waited for a
 * client's files with no client there. `preparing`: the box did not get to the command in PREPARE_MS.
 * `ceiling`, `stalled`: the command ran too long, or did nothing. `listening`: a server nobody can reach.
 */
export type StopReason = "orphaned" | "unclaimed" | "preparing" | "ceiling" | "stalled" | "listening";
export type Verdict = { readonly kind: "go" } | { readonly kind: "stop"; readonly reason: StopReason };

/** What a check may spend before its command starts: history, setup, provision, the wait for the worktree and for memory. Its `timeoutMinutes` count from the command's start. */
export const PREPARE_MS = 3 * 60 * 60_000;
/** A command that is not watched, listens on a port and has no client is a server nobody can reach: it gets this long to do something, when its stall window is longer. */
export const LISTENER_MS = 10 * 60_000;
/** The CPU time a job's processes must use within its stall window to count as working: 2% of one core, so the timers of a hung process never do. */
export const stallCpuMs = (stallMs: number) => Math.max(1000, stallMs / 50);

const GO: Verdict = { kind: "go" };
const stop = (reason: StopReason): Verdict => ({ kind: "stop", reason });

/** Pure. The whole policy for when a job is stopped without being asked. */
export function judge(clock: JobClock, lifetime: Lifetime, now: number): Verdict {
  lifetime = jobValue(lifetime) as Lifetime;
  if (!clock.confirmed) return now - clock.startedAt > LEASE_MS ? stop("orphaned") : GO;
  if (clock.needsClient && !clock.linked) return now - clock.lastClientAt > LEASE_MS ? stop("unclaimed") : GO;
  switch (lifetime.kind) {
    case "result": {
      if (clock.commandAt === null) {
        if (now - clock.startedAt > PREPARE_MS) return stop("preparing");
      } else if (now - clock.commandAt > lifetime.ceilingMs) return stop("ceiling");
      const idle = now - clock.lastProgressAt;
      if (idle > lifetime.stallMs) return stop("stalled");
      return clock.commandAt !== null && clock.listening && !clock.linked && idle > LISTENER_MS ? stop("listening") : GO;
    }
    case "service":
      return now - clock.lastClientAt > lifetime.orphanMs ? stop("orphaned") : GO;
  }
}

// ------------------------------------------------------------- journal

/** Output beyond this is dropped from the middle of the journal. */
const JOURNAL_BYTES = 64 * 1024 * 1024;

export interface JournalEntry { readonly n: number; readonly line: string }

/**
 * The frames of one job on disk, numbered as on the wire: the only replay
 * store. Output frames beyond `limit` bytes are dropped from the middle,
 * keeping the first eighth and the newest; every other frame is kept.
 */
export interface Journal {
  /** The number of the newest frame. */
  readonly last: number;
  append(frame: FromBox): number;
  /** Frames after `seen`; `tail` keeps only the output frames that hold the newest `tail` lines. */
  read(seen: number, tail?: number): Iterable<JournalEntry>;
  /** Whether `read(seen, tail)` leaves output out. */
  trims(seen: number, tail: number): boolean;
  close(): void;
}

interface Slot { readonly n: number; readonly offset: number; readonly bytes: number; readonly output: boolean }

const FRAME_HEAD = /^\{"n":(\d+),"t":"([a-z-]+)"/;

/** Opens (or creates) the journal in `dir`; a torn last line from a crash is cut off. */
export function openJournal(dir: string, limit = JOURNAL_BYTES): Journal {
  const file = path.join(dir, "journal");
  fs.mkdirSync(dir, { recursive: true });
  let slots = index(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
  const end = () => (slots.length ? slots.at(-1)!.offset + slots.at(-1)!.bytes : 0);
  fs.writeFileSync(file, "", { flag: "a" });
  fs.truncateSync(file, end());
  let fd = fs.openSync(file, "a+");
  let outputBytes = slots.reduce((sum, slot) => sum + (slot.output ? slot.bytes : 0), 0);
  let last = slots.at(-1)?.n ?? 0;

  const lineOf = (slot: Slot) => {
    const buffer = Buffer.alloc(slot.bytes);
    fs.readSync(fd, buffer, 0, slot.bytes, slot.offset);
    return buffer.toString("utf8");
  };

  /** Keeps every frame but output, the first eighth of the output and the newest, to three quarters of the limit. */
  const trim = () => {
    const outputs = slots.filter((slot) => slot.output);
    const keep = new Set<Slot>();
    let kept = 0;
    for (const slot of outputs) {
      if (kept + slot.bytes > limit / 8) break;
      kept += slot.bytes;
      keep.add(slot);
    }
    for (let i = outputs.length - 1; i >= 0 && !keep.has(outputs[i]!) && kept + outputs[i]!.bytes <= limit * 0.75; i--) {
      kept += outputs[i]!.bytes;
      keep.add(outputs[i]!);
    }
    const tmp = `${file}.trim.${process.pid}.${randomBytes(4).toString("hex")}`;
    const copyBuf = Buffer.allocUnsafe(64 * 1024);
    const nextSlots: Slot[] = [];
    let offset = 0;
    const outFd = fs.openSync(tmp, "w");
    try {
      for (const slot of slots) {
        if (slot.output && !keep.has(slot)) continue;
        let left = slot.bytes;
        let readAt = slot.offset;
        while (left > 0) {
          const want = Math.min(left, copyBuf.length);
          const got = fs.readSync(fd, copyBuf, 0, want, readAt);
          if (got <= 0) break;
          let wrote = 0;
          while (wrote < got) wrote += fs.writeSync(outFd, copyBuf, wrote, got - wrote);
          readAt += got;
          left -= got;
        }
        nextSlots.push({ n: slot.n, offset, bytes: slot.bytes - left, output: slot.output });
        offset += slot.bytes - left;
      }
      fs.closeSync(outFd);
      fs.renameSync(tmp, file);
    } catch (error) {
      try { fs.closeSync(outFd); } catch { /* already closed */ }
      fs.rmSync(tmp, { force: true });
      throw error;
    }
    fs.closeSync(fd);
    fd = fs.openSync(file, "a+");
    slots = nextSlots;
    outputBytes = kept;
  };

  /** The slots after `seen`, and of them the output a `tail` leaves out. */
  const select = (seen: number, tail: number | undefined) => {
    let first = 0;
    for (let hi = slots.length; first < hi;) {
      const mid = (first + hi) >> 1;
      if (slots[mid]!.n <= seen) first = mid + 1;
      else hi = mid;
    }
    const shown = slots.slice(first);
    if (tail === undefined) return { shown, skip: new Set<Slot>() };
    const outputs = shown.filter((slot) => slot.output);
    let lines = 0;
    let from = outputs.length;
    while (from > 0 && lines < tail) lines += newlines(lineOf(outputs[--from]!));
    return { shown, skip: new Set(outputs.slice(0, from)) };
  };

  return {
    get last() { return last; },
    append(frame) {
      const line = encode(frame, ++last);
      const bytes = Buffer.byteLength(line);
      const output = frame.t === "out" || frame.t === "err";
      fs.writeSync(fd, line);
      slots.push({ n: last, offset: end(), bytes, output });
      if (output && (outputBytes += bytes) > limit) trim();
      return last;
    },
    *read(seen, tail) {
      const { shown, skip } = select(seen, tail);
      for (const slot of shown) if (!skip.has(slot)) yield { n: slot.n, line: lineOf(slot) };
    },
    trims(seen, tail) { return select(seen, tail).skip.size > 0; },
    close() { fs.closeSync(fd); },
  };
}

function index(text: string): Slot[] {
  const slots: Slot[] = [];
  let bytesBefore = 0;
  for (let start = 0, newline = text.indexOf("\n"); newline >= 0; start = newline + 1, newline = text.indexOf("\n", start)) {
    const line = text.slice(start, newline + 1);
    const head = FRAME_HEAD.exec(line);
    if (!head) break;
    const bytes = Buffer.byteLength(line);
    slots.push({ n: Number(head[1]), offset: bytesBefore, bytes, output: head[2] === "out" || head[2] === "err" });
    bytesBefore += bytes;
  }
  return slots;
}

const newlines = (line: string) => {
  const data = (JSON.parse(line) as { data?: unknown }).data;
  return typeof data === "string" ? Buffer.from(data, "base64").toString().split("\n").length - 1 : 0;
};

// ------------------------------------------------------------- jobs on disk

export const bootId = () => { try { return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { return ""; } };

const PROC = fs.existsSync("/proc/self/cmdline");

/** The arguments a running process was started with, none when it is gone; from `ps` where there is no /proc (a test on macOS). */
function argvOf(pid: number): string[] {
  if (PROC) { try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); } catch { return []; } }
  const ps = spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
  return ps.status === 0 ? ps.stdout.trim().split(/\s+/) : [];
}

/** Whether `pid` is a process of the run `runId`: its owner, or the relay that starts it. Another process that got the pid later is not. */
export const runs = (pid: number, runId: string) => argvOf(pid).includes(runId);

/** A finished job waits this long for a client to collect it by its id. */
const KEEP_MS = 7 * 24 * 60 * 60_000;
/** A finished job no client took is joined by a start of the same command on the same files for this long; later that start runs anew. */
export const JOIN_FINISHED_MS = 60 * 60_000;

/** What a job is, fixed by its start. `client` is the client that started it. */
export interface JobInfo {
  readonly job: JobKey;
  readonly key: string;
  readonly cwd: string;
  readonly script: string | null;
  readonly argv: readonly string[];
  readonly tree: Sha;
  readonly kind: Lifetime["kind"];
  readonly client: string;
}

/** `info` is null until the start frame arrives. */
export type JobState =
  | { readonly s: "live"; readonly startedAt: number; readonly pid: number; readonly boot: string; readonly phase: Exclude<JobPhase, "finished">; readonly linked: boolean; readonly info: JobInfo | null }
  /**
   * `owed`: how many clients that followed it may come back for its exit; it is forgotten when the last has it.
   * `collectedAt`: when a client took its exit; it waits OWED_MS from then for the others.
   */
  | {
    readonly s: "finished"; readonly startedAt: number; readonly at: number; readonly exitCode: number | null;
    readonly owed?: number; readonly collectedAt?: number | null; readonly info: JobInfo | null;
  };

/** One line of `vibestack-remote runs`. */
export interface JobListing {
  readonly runId: string;
  readonly argv: readonly string[];
  readonly script: string | null;
  readonly phase: JobPhase;
  readonly startedAt: number;
  readonly exitCode: number | null;
}

/** Why another process signals a job's owner: to stop it, or (`moved`) to tell it a start moved its worktree to other files. */
export type StopWhy = "cancelled" | "superseded" | "moved";
const STOP_WHYS: readonly StopWhy[] = ["cancelled", "superseded", "moved"];

const root = () => path.join(os.homedir(), ".vibestack");
export const runsDir = () => path.join(root(), "runs");
export const jobDir = (runId: string) => path.join(runsDir(), jobText(runId));
const byJob = (job: JobKey) => path.join(runsDir(), "by-job", jobText(job));
const movedMark = (runId: string) => path.join(jobDir(runId), "moved");
const stoppedDir = () => path.join(root(), "stopped");

const writeAtomically = (file: string, body: string) => writeFileAtomically(file, body, { dirMode: 0o700 });

export function readJob(runId: string): JobState | null {
  try {
    const value = jobValue(JSON.parse(fs.readFileSync(path.join(jobDir(runId), "job.json"), "utf8"))) as { s?: unknown };
    return value.s === "live" || value.s === "finished" ? value as JobState : null;
  } catch { return null; }
}

export function writeJob(runId: string, state: JobState) {
  writeAtomically(path.join(jobDir(runId), "job.json"), JSON.stringify(jobValue(state)));
}

/** A live job whose owner is still running on this boot. */
/**
 * A client that followed a job and left it, or lost its link, is expected back for this long: until then another
 * client taking the exit does not forget the job, and such a client still collects it by its id.
 */
export const OWED_MS = 10 * 60_000;

/** A finished job whose exit a client took more than OWED_MS ago: nobody is owed it any more. */
const expired = (state: JobState, now: number) => state.s === "finished" && typeof state.collectedAt === "number" && now - state.collectedAt > OWED_MS;

export const isLive = (runId: string, state: JobState | null): boolean => { const plain = jobValue(state) as JobState | null; return plain?.s === "live" && plain.boot === bootId() && runs(plain.pid, jobText(runId)); };

/**
 * Whether a job still stands for its key: the box worktree holds the files it started on and has held them
 * since. A job that has not moved the worktree to its files yet stands for them until it does, and so does a
 * live one whose start frame has not arrived: the key it was claimed for names those files.
 */
function onItsFiles(runId: string, state: JobState): boolean {
  if (fs.existsSync(movedMark(runId))) return false;
  if (!state.info) return state.s === "live";
  const at = worktreeAt(state.info.key);
  return at === null || at.tree === state.info.tree || (state.s === "live" && state.phase === "preparing" && !at.runs.includes(runId));
}

/**
 * The job a start with `job` joins: one that is live, or finished within JOIN_FINISHED_MS with a result no client
 * has taken, on the files the worktree holds now. Null: start a new job. Once a client took the exit, a start runs anew: every
 * retry is a new client, so one agent that detached and came back would otherwise be served the same result
 * again; the clients still owed it collect it by its id.
 */
export function findJob(job: JobKey): { readonly runId: string; readonly state: JobState } | null {
  job = jobText(job) as JobKey;
  let runId: string;
  try { runId = jobText(fs.readFileSync(byJob(job), "utf8")); } catch { return null; }
  const state = readJob(runId);
  if (state && ((state.s === "finished" && (state.collectedAt ?? null) === null && Date.now() - state.at < JOIN_FINISHED_MS) || isLive(runId, state)) && onItsFiles(runId, state)) return { runId, state };
  forgetKey(job, runId);
  return null;
}

/** Names `runId` as the job for `job`; false when another start named one first. */
export function claimJob(job: JobKey, runId: string): boolean {
  job = jobText(job) as JobKey;
  runId = jobText(runId);
  const entry = byJob(job);
  fs.mkdirSync(path.dirname(entry), { recursive: true, mode: 0o700 });
  const scratch = `${entry}.${process.pid}.${randomBytes(4).toString("hex")}`;
  fs.writeFileSync(scratch, runId);
  try {
    fs.linkSync(scratch, entry);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    fs.rmSync(scratch, { force: true });
  }
}

const forgetKey = (job: JobKey, runId: string) => {
  try { if (fs.readFileSync(byJob(job), "utf8") === runId) fs.rmSync(byJob(job), { force: true }); } catch { /* already gone */ }
};

/** A client took a finished job's exit: forgets the job unless other clients that followed it may still come back for it. */
export function collected(runId: string): Promise<void> {
  return withLock(`${jobDir(runId)}.collect.lock`, () => {
    const state = readJob(runId);
    if (state?.s !== "finished") return;
    const owed = (state.owed ?? 0) - 1;
    if (owed > 0) writeJob(runId, { ...state, owed, collectedAt: state.collectedAt ?? Date.now() });
    else forgetJob(runId);
  });
}

/** Removes a job and its key: a client took its result, or nobody can want it. */
export function forgetJob(runId: string) {
  const job = readJob(runId)?.info?.job;
  if (job) forgetKey(job, runId);
  fs.rmSync(jobDir(runId), { recursive: true, force: true });
}

/** Forgets a job the box stopped, leaving one line for a client that comes back for it by its id. */
export function buryJob(runId: string, why: string) {
  forgetJob(runId);
  writeAtomically(path.join(stoppedDir(), jobText(runId)), jobText(why));
}

/** Why the box stopped and forgot the job `runId`; null when it did not. */
export function epitaph(runId: string): string | null {
  try { return fs.readFileSync(path.join(stoppedDir(), runId), "utf8"); } catch { return null; }
}

function listJobs(): { readonly runId: string; readonly state: JobState }[] {
  let names: string[];
  try { names = fs.readdirSync(runsDir(), { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== "by-job").map((entry) => entry.name); } catch { return []; }
  return names.flatMap((runId) => {
    const state = readJob(runId);
    return state ? [{ runId, state }] : [];
  });
}

/** This worktree's live jobs and the finished ones no client has collected, oldest first. */
export function jobsOf(key: string): JobListing[] {
  return listJobs()
    .filter(({ runId, state }) => state.info?.key === key && (state.s === "finished" || isLive(runId, state)))
    .map(({ runId, state }): JobListing => ({
      runId, argv: state.info!.argv, script: state.info!.script, startedAt: state.startedAt,
      phase: state.s === "finished" ? "finished" : state.phase, exitCode: state.s === "finished" ? state.exitCode : null,
    }))
    .sort((a, b) => a.startedAt - b.startedAt);
}

/** What of a start decides which older jobs it replaces. */
export type Replacing = Pick<JobInfo, "key" | "cwd" | "script" | "argv" | "tree" | "kind">;

const sameArgv = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((arg, i) => arg === b[i]);

/**
 * Pure. Whether the start `next` replaces the live job `job`, which has no linked client: never unless
 * both are of one worktree, directory and kind. A check replaces the same command on other files: its
 * result would describe files that have changed. A dev server replaces every server of its script, whatever
 * its files and arguments: the ports and memory an abandoned one holds are the new one's.
 */
export function replaces(next: Replacing, job: Replacing): boolean {
  if (job.key !== next.key || job.cwd !== next.cwd || job.kind !== next.kind) return false;
  if (next.kind === "service" && next.script !== null) return job.script === next.script;
  return sameArgv(job.argv, next.argv) && (next.kind === "service" || job.tree !== next.tree);
}

/**
 * The live jobs with no linked client that the start `next`, running as `self`, replaces. A job whose worktree
 * another start moved runs on a mix of files, which no start's tree names: the same command replaces it whatever its files.
 */
export function superseded(self: string, next: Replacing): { readonly runId: string; readonly startedAt: number }[] {
  return listJobs().flatMap(({ runId, state }) => {
    if (runId === self || state.s !== "live" || state.linked || state.info === null) return [];
    const info = fs.existsSync(movedMark(runId)) ? { ...state.info, tree: "" } : state.info;
    return replaces(next, info) && isLive(runId, state) ? [{ runId, startedAt: state.startedAt }] : [];
  });
}

/** Asks a live job's owner to stop, saying why; a finished job is forgotten. False: no such job. */
export function stopJob(runId: string, why: StopWhy): boolean {
  const state = readJob(runId);
  if (state?.s === "finished") { forgetJob(runId); return true; }
  if (!isLive(runId, state) || state?.s !== "live") return false;
  const dir = jobDir(runId);
  if (!fs.existsSync(dir)) return false;
  const stopFile = path.join(dir, "stop");
  if (why === "moved") {
    const existing = (() => { try { return fs.readFileSync(stopFile, "utf8"); } catch { return ""; } })();
    if (existing === "cancelled" || existing === "superseded") {
      try { process.kill(state.pid, "SIGUSR2"); return true; } catch { return false; }
    }
  }
  try {
    writeAtomically(stopFile, why);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try { process.kill(state.pid, "SIGUSR2"); return true; } catch { return false; }
}

export function stopWhy(runId: string): StopWhy {
  try {
    const why = fs.readFileSync(path.join(jobDir(runId), "stop"), "utf8");
    return STOP_WHYS.find((known) => known === why) ?? "cancelled";
  } catch { return "cancelled"; }
}

/** Forgets finished jobs nobody collected, jobs a restart ended and the lines stopped jobs left, after KEEP_MS. */
export function sweepJobs(now = Date.now()) {
  for (const { runId, state } of listJobs()) {
    const since = state.s === "finished" ? state.at : state.startedAt;
    if (expired(state, now) || (now - since > KEEP_MS && (state.s === "finished" || !isLive(runId, state)))) forgetJob(runId);
  }
  let left: string[];
  try { left = fs.readdirSync(stoppedDir()); } catch { return; }
  for (const name of left) {
    const file = path.join(stoppedDir(), name);
    try { if (now - fs.statSync(file).mtimeMs > KEEP_MS) fs.rmSync(file, { force: true }); } catch { /* swept by another owner */ }
  }
}

// ------------------------------------------------------------- the worktree's files

/**
 * What a box worktree holds: the laptop state last moved into it (`tree` is its files), the result that laptop
 * said it had applied (`delivered`), and the jobs that took these files and run on them (`runs`).
 */
export interface WorktreeAt { readonly state: Sha; readonly tree: Sha; readonly delivered: Sha | null; readonly runs: readonly string[] }

const atFile = (key: string) => path.join(root(), "state", key, "at.json");

export function worktreeAt(key: string): WorktreeAt | null {
  try {
    const value = JSON.parse(fs.readFileSync(atFile(key), "utf8")) as Partial<WorktreeAt>;
    return typeof value.state === "string" && typeof value.tree === "string" && Array.isArray(value.runs)
      ? { state: value.state, tree: value.tree, delivered: typeof value.delivered === "string" ? value.delivered : null, runs: value.runs.filter((run) => typeof run === "string") }
      : null;
  } catch { return null; }
}

/**
 * Records that the job `runId` moved the worktree `key` to `to`; call it under the worktree's lock, with the
 * move. When these are other files than the worktree held, the jobs that ran on those lose their key, so no
 * start joins a job whose result would describe files it did not start on, and each live check is told
 * (`moved`): it goes on, on a mix of both, and its files are not brought back. Only a newer start of the same
 * command stops it (`superseded`).
 */
export function moveWorktree(key: string, to: Omit<WorktreeAt, "runs">, runId: string) {
  const before = worktreeAt(key);
  const same = before?.tree === to.tree;
  for (const other of same ? [] : before?.runs ?? []) {
    const state = readJob(other);
    if (!state?.info) continue;
    forgetKey(state.info.job, other);
    if (other === runId) continue;
    try { fs.writeFileSync(movedMark(other), ""); } catch { continue; }
    if (state.s === "live" && state.info.kind === "result") stopJob(other, "moved");
  }
  const riding = same ? before.runs.filter((other) => other !== runId && fs.existsSync(jobDir(other))) : [];
  writeAtomically(atFile(key), JSON.stringify({ ...to, runs: [...riding, runId] } satisfies WorktreeAt));
}

// ------------------------------------------------------------- staying on

/** The states in which boat reports a sandbox on: asked by the laptop, and by the sandbox about itself. */
export const BOAT_ON = /running|ready|idle|provisioned/i;

/** Who keeps the box on: the box itself, or only the heartbeat of a connected client. */
export type StayedOnBy = "self" | "laptop";

/** One run of the stay-on command, stopped after `timeoutMs`: null when it worked, else why it did not. */
function renew(stayOn: StayOn, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(stayOn.argv[0]!, stayOn.argv.slice(1), { stdio: "ignore", detached: true, env: { ...process.env, BOAT_NO_UPDATE: "1" } });
    const late = setTimeout(() => {
      if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }
      resolve(`no answer in ${Math.round(timeoutMs / 1000)} s`);
    }, timeoutMs);
    const done = (failure: string | null) => { clearTimeout(late); resolve(failure); };
    child.once("error", (error) => done(error.message));
    child.once("exit", (code, signal) => done(code === 0 ? null : `exit ${code ?? signal}`));
  });
}

/**
 * Runs `stayOn.argv` every `everyMs` until `ended` resolves, and once more
 * then, so the box stops `idleMs` after its last job ended. A renewal that
 * fails, or does not answer within `timeoutMs`, is tried again after a tenth
 * of `everyMs`, for as long as the job lives. `report` hears "laptop" and why
 * when renewals start to fail (a connected client's heartbeat is then all that
 * keeps the box on) and "self" when they work again. Resolves when the last
 * renewal is over. Many owners running it at once is harmless: it sets a
 * remaining lifetime, it does not add to one. The command runs with
 * BOAT_NO_UPDATE=1, so boat's CLI never stops to update itself.
 */
export function keepOn(stayOn: StayOn, ended: Promise<void>, report: (by: StayedOnBy, why: string) => void, timeoutMs = 60_000): Promise<void> {
  return new Promise((resolve) => {
    let over = false;
    let failing = false;
    let timer: NodeJS.Timeout | undefined;
    const round = async () => {
      const failure = await renew(stayOn, timeoutMs);
      if (over) return;
      if ((failure !== null) !== failing) {
        failing = failure !== null;
        report(failing ? "laptop" : "self", failure ?? "");
      }
      timer = setTimeout(() => void round(), failing ? stayOn.everyMs / 10 : stayOn.everyMs);
    };
    void ended.then(async () => {
      over = true;
      clearTimeout(timer);
      await renew(stayOn, timeoutMs);
      resolve();
    });
    void round();
  });
}
