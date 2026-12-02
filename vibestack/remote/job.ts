// A run on the box is a job: it outlives every ssh link and every client, and
// ends by its Lifetime (judge), by cancel, or when a newer start replaces it.
// Its frames are kept in a journal on disk, so a reconnect, a late attach and
// a collect after the owner exited all read the same record. Box side.
//
// Layout under ~/.vibestack/runs:
//   <runId>/job.json      JobState, written by the relay that starts the job, then by its owner
//   <runId>/journal       every frame the job sent, numbered as on the wire
//   <runId>/stop          why the owner was asked to stop (cancelled, superseded)
//   by-job/<JobKey>       the runId of the job a start with that key joins
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encode, LEASE_MS, type FromBox, type JobKey, type JobPhase, type Sha, type StayOn } from "./wire.ts";

/** How a job ends when nobody ends it. Derived from `watch`. */
export type Lifetime =
  /** A check, build or test: its value is its result. Client silence never stops it. */
  | { readonly kind: "result"; readonly ceilingMs: number; readonly stallMs: number }
  /** A dev server: its value is being reachable. It outlives a silent client by `orphanMs`. */
  | { readonly kind: "service"; readonly orphanMs: number };

/** Everything `judge` reads, from the owner's counters. */
export interface JobClock {
  readonly startedAt: number;
  readonly lastClientAt: number;
  /** The last time the job's processes gained CPU time or wrote output. */
  readonly lastProgressAt: number;
  /** A client acknowledged the job: from then on, the user's commands may run. */
  readonly confirmed: boolean;
}

export type StopReason = "orphaned" | "ceiling" | "stalled";
export type Verdict = { readonly kind: "go" } | { readonly kind: "stop"; readonly reason: StopReason };

const GO: Verdict = { kind: "go" };
const stop = (reason: StopReason): Verdict => ({ kind: "stop", reason });

/** Pure. The whole policy for when a job is stopped without being asked. */
export function judge(clock: JobClock, lifetime: Lifetime, now: number): Verdict {
  if (!clock.confirmed) return now - clock.startedAt > LEASE_MS ? stop("orphaned") : GO;
  switch (lifetime.kind) {
    case "result":
      if (now - clock.startedAt > lifetime.ceilingMs) return stop("ceiling");
      return now - clock.lastProgressAt > lifetime.stallMs ? stop("stalled") : GO;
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
    const text = slots.filter((slot) => !slot.output || keep.has(slot)).map(lineOf).join("");
    fs.writeFileSync(`${file}.trim`, text);
    fs.renameSync(`${file}.trim`, file);
    fs.closeSync(fd);
    fd = fs.openSync(file, "a+");
    slots = index(text);
    outputBytes = kept;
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
      let first = 0;
      for (let hi = slots.length; first < hi;) {
        const mid = (first + hi) >> 1;
        if (slots[mid]!.n <= seen) first = mid + 1;
        else hi = mid;
      }
      const shown = slots.slice(first);
      let skip = new Set<Slot>();
      if (tail !== undefined) {
        const outputs = shown.filter((slot) => slot.output);
        let lines = 0;
        let from = outputs.length;
        while (from > 0 && lines < tail) lines += newlines(lineOf(outputs[--from]!));
        skip = new Set(outputs.slice(0, from));
      }
      for (const slot of shown) if (!skip.has(slot)) yield { n: slot.n, line: lineOf(slot) };
    },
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

/** A finished job waits this long for a client to collect it. */
const KEEP_MS = 7 * 24 * 60 * 60_000;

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
  | { readonly s: "finished"; readonly startedAt: number; readonly at: number; readonly exitCode: number | null; readonly info: JobInfo | null };

/** One line of `vibestack-remote runs`. */
export interface JobListing {
  readonly runId: string;
  readonly argv: readonly string[];
  readonly script: string | null;
  readonly phase: JobPhase;
  readonly startedAt: number;
  readonly exitCode: number | null;
}

export type StopWhy = "cancelled" | "superseded";

export const runsDir = () => path.join(os.homedir(), ".vibestack", "runs");
export const jobDir = (runId: string) => path.join(runsDir(), runId);
const byJob = (job: JobKey) => path.join(runsDir(), "by-job", job);

export function readJob(runId: string): JobState | null {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(jobDir(runId), "job.json"), "utf8")) as { s?: unknown };
    return value.s === "live" || value.s === "finished" ? value as JobState : null;
  } catch { return null; }
}

export function writeJob(runId: string, state: JobState) {
  const file = path.join(jobDir(runId), "job.json");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(state));
  fs.renameSync(`${file}.${process.pid}`, file);
}

/** A live job whose owner is still running on this boot. */
export const isLive = (runId: string, state: JobState | null): boolean => state?.s === "live" && state.boot === bootId() && runs(state.pid, runId);

/** The job a start with `job` joins: one that is live, or finished with a result no client has taken. Null: start a new job. */
export function findJob(job: JobKey): { readonly runId: string; readonly state: JobState } | null {
  let runId: string;
  try { runId = fs.readFileSync(byJob(job), "utf8"); } catch { return null; }
  const state = readJob(runId);
  if (state && (state.s === "finished" ? state.info !== null : isLive(runId, state))) return { runId, state };
  forgetKey(job, runId);
  return null;
}

/** Names `runId` as the job for `job`; false when another start named one first. */
export function claimJob(job: JobKey, runId: string): boolean {
  const entry = byJob(job);
  fs.mkdirSync(path.dirname(entry), { recursive: true, mode: 0o700 });
  const scratch = `${entry}.${process.pid}`;
  fs.writeFileSync(scratch, runId);
  try {
    fs.linkSync(scratch, entry);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(scratch, { force: true });
  }
}

const forgetKey = (job: JobKey, runId: string) => {
  try { if (fs.readFileSync(byJob(job), "utf8") === runId) fs.rmSync(byJob(job), { force: true }); } catch { /* already gone */ }
};

/** Removes a job and its key: a client took its result, or nobody can want it. */
export function forgetJob(runId: string) {
  const job = readJob(runId)?.info?.job;
  if (job) forgetKey(job, runId);
  fs.rmSync(jobDir(runId), { recursive: true, force: true });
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

/** The live jobs with no linked client that the start `next`, running as `self`, replaces. */
export function superseded(self: string, next: Replacing): { readonly runId: string; readonly startedAt: number }[] {
  return listJobs().flatMap(({ runId, state }) => (runId !== self && state.s === "live" && !state.linked && state.info !== null &&
    replaces(next, state.info) && isLive(runId, state) ? [{ runId, startedAt: state.startedAt }] : []));
}

/** Asks a live job's owner to stop, saying why; a finished job is forgotten. False: no such job. */
export function stopJob(runId: string, why: StopWhy): boolean {
  const state = readJob(runId);
  if (state?.s === "finished") { forgetJob(runId); return true; }
  if (!isLive(runId, state) || state?.s !== "live") return false;
  fs.writeFileSync(path.join(jobDir(runId), "stop"), why);
  try { process.kill(state.pid, "SIGUSR2"); return true; } catch { return false; }
}

export function stopWhy(runId: string): StopWhy {
  try { return fs.readFileSync(path.join(jobDir(runId), "stop"), "utf8") === "superseded" ? "superseded" : "cancelled"; } catch { return "cancelled"; }
}

/** Forgets finished jobs nobody collected, and jobs a restart ended, after KEEP_MS. */
export function sweepJobs(now = Date.now()) {
  for (const { runId, state } of listJobs()) {
    const since = state.s === "finished" ? state.at : state.startedAt;
    if (now - since > KEEP_MS && (state.s === "finished" || !isLive(runId, state))) forgetJob(runId);
  }
}

// ------------------------------------------------------------- staying on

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
