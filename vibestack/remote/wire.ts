// The run session between the client and the box agent: one JSON object per
// line, client to box (ToBox) and box to client (FromBox). A run is a job on
// the box that outlives any one ssh link and any one client: every run frame
// carries a per-direction number `n`, the box keeps its frames in the job's
// journal, and a new link resumes with `hello` and `ack` (Link). Several
// clients may follow one job, each from its own place in the journal. A link's
// end, or `detach`, only leaves the job; `bye` ends it for a client that has
// its exit, and stops a job no other client follows. Shared by client.ts and box.ts.
import { StringDecoder } from "node:string_decoder";
import type { BoxFacts } from "./adopt.ts";
import type { Lifetime, StayedOnBy } from "./job.ts";
import type { PackRemote } from "./packs.ts";
import type { Requirements } from "./project.ts";
import { safePath } from "./tree.ts";
import type { WarmReport } from "./warm.ts";

export type Sha = string;

/** Same worktree, directory, command, environment and files: two starts with one JobKey are one job. */
export type JobKey = string & { readonly __job: unique symbol };
export const isJobKey = (value: unknown): value is JobKey => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

/** How a box keeps itself on while it has work: run `argv` every `everyMs`, which leaves it on for `idleMs`. */
export interface StayOn { readonly argv: readonly string[]; readonly everyMs: number; readonly idleMs: number }

export interface RunRequest {
  /** Digest of the agent files; must equal the box copy. */
  readonly agent: string;
  readonly repoKey: string;
  /** Names the box worktree's refs and state. */
  readonly key: string;
  /** Absolute worktree path, identical on the box when it can be. */
  readonly worktree: string;
  /** The laptop's home directory: the box keeps its depot under the same path when it can. */
  readonly home: string;
  /** Command directory relative to the worktree ("" for the root). */
  readonly cwd: string;
  readonly origin: string | null;
  /** The newest commit of the laptop's history that origin has, as far as the laptop knows: a box that lacks it fetches origin itself. */
  readonly upstream: Sha | null;
  readonly state: Sha;
  /** The tree of `state`: the files themselves, whatever HEAD they sit on. */
  readonly tree: Sha;
  readonly head: Sha | null;
  /** The last result this worktree applied: its outputs are on the laptop though it never sends them. */
  readonly delivered: Sha | null;
  readonly argv: readonly string[];
  readonly script: string | null;
  readonly env: Readonly<Record<string, string>>;
  readonly needs: Requirements;
  readonly job: JobKey;
  /** Null: boxes of this provider never stop. */
  readonly stayOn: StayOn | null;
  /** The shared spec-result store, when this machine has one and allows boxes to use it. */
  readonly packs: PackRemote | null;
}

export type Outcome = "exited" | "oom" | "cancelled" | "failed";

export interface RunRecord {
  readonly runId: string;
  readonly box: string;
  readonly worktree: string;
  readonly script: string | null;
  readonly argv: readonly string[];
  readonly outcome: Outcome;
  /** The command's own exit code; 137 for oom, 130 for cancelled. */
  readonly exitCode: number;
  readonly waitedMs: number;
  readonly setupMs: number;
  readonly durationMs: number;
  /** The run's memory need before the box capped it at limitBytes. */
  readonly requestedBytes: number;
  readonly limitBytes: number;
  /** The highest RSS sum of the run's processes, sampled each second: what the command itself needs. */
  readonly peakBytes: number;
  /** The sum of the run's cgroup memory.peak and memory.swap.peak; 0 when the run had no scope. */
  readonly cgroupPeakBytes: number;
  /** The run's cgroup memory.swap.peak in bytes, when compressed overflow was measured. */
  readonly swapPeakBytes?: number;
  /** Processes of the run the kernel killed for memory, whatever ended the run. */
  readonly oomKills: number;
  /**
   * Why the kernel killed them: the run reached its own limit (`limit`), or the runs together filled the memory they
   * share while this one was under its own (`slice`). Absent from older boxes and from runs nothing killed.
   */
  readonly oomCause?: "limit" | "slice";
  readonly boxMemoryBytes: number;
  readonly endedAt: string;
  /** What the depot's spec pool did for a run that started its command. */
  readonly warm?: WarmReport;
  /** What the box holds after a run that started its command: what an image saved from it now would carry. */
  readonly facts?: BoxFacts;
}

export type ToBox =
  | { readonly t: "start"; readonly run: RunRequest }
  /** A state is in the box's repository under `ref`, which the box deletes once applied. */
  | { readonly t: "pushed"; readonly state: Sha; readonly ref: string }
  | { readonly t: "signal"; readonly name: "SIGINT" | "SIGTERM" }
  | { readonly t: "stdin"; readonly data: string }
  | { readonly t: "stdin-end" }
  /** The answer to `ask-token`: a token the box may fetch origin with for this job, never stored; null when this machine has none. */
  | { readonly t: "token"; readonly token: string | null }
  /** The client is leaving; the job goes on by its Lifetime. */
  | { readonly t: "detach" }
  /** The client is done with the run: stop whatever still runs, forget the job. */
  | { readonly t: "bye" };

export type JobPhase = "preparing" | "running" | "finished";

/** Unnumbered, never replayed: opens a link, acknowledges frames, and says whose job it carries. */
export type Link =
  /**
   * First line of every link: the last box frame the client handled. `client` names the client process:
   * its newer link retires its older one, and other clients follow the job beside it. `tail` limits what
   * a client that joins another's job is shown of the output written before it came, to the newest lines.
   */
  | { readonly t: "hello"; readonly seen: number; readonly client: string; readonly tail?: number }
  /** Client: the last box frame it handled. Box: the last frame of this client it applied, and its run. */
  | { readonly t: "ack"; readonly n: number; readonly run?: string }
  /** Box: this link joined a job another client started; its frames are this job's. `trimmed`: older output was left out. */
  | { readonly t: "attached"; readonly run: string; readonly startedAt: number; readonly phase: JobPhase; readonly trimmed: boolean }
  /** Box: this client's cancel only took it off the job, which `followers` other clients still follow. */
  | { readonly t: "left"; readonly followers: number }
  /** Box: this machine is shutting down under a connection that outlived it (`detail`); it ran nothing for this link. */
  | { readonly t: "down"; readonly detail: string }
  /** Box: no job by that id. `restarted`: the box restarted under it. `stopped`: the box stopped and forgot it, and `detail` says why. */
  | { readonly t: "gone"; readonly why: "unknown" | "restarted" }
  | { readonly t: "gone"; readonly why: "stopped"; readonly detail: string };

export interface Numbered<F> { readonly n: number; readonly frame: F }

/** How often a linked client acknowledges; also its keepalive. */
export const PING_MS = 15_000;
/** A job no client confirmed within this long is dropped: nothing of the user's ran for it. */
export const LEASE_MS = Number(process.env.VS_LEASE_MS ?? 240_000);

export type Phase = "seeding" | "worktree" | "setup" | "provision" | "start" | "waiting";

export type FromBox =
  | { readonly t: "need"; readonly state: Sha; readonly repo: string }
  /** The box is about to fetch from origin and asks for a token to do it with. */
  | { readonly t: "ask-token" }
  | { readonly t: "phase"; readonly phase: Phase; readonly detail: string }
  | { readonly t: "out" | "err"; readonly data: string }
  | { readonly t: "port"; readonly port: number; readonly open: boolean }
  | { readonly t: "synced"; readonly state: Sha }
  /** Who keeps the box on changed: `laptop` when the box's own renewals fail (`why`), `self` when they work again. */
  | { readonly t: "stay-on"; readonly by: StayedOnBy; readonly why: string }
  | { readonly t: "result"; readonly base: Sha; readonly result: Sha; readonly ref: string }
  | { readonly t: "exit"; readonly record: RunRecord }
  | { readonly t: "fatal"; readonly message: string };

export const encode = (frame: ToBox | FromBox | Link, n?: number): string => JSON.stringify(n === undefined ? frame : { n, ...frame }) + "\n";

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isSha = (value: unknown): value is Sha => typeof value === "string" && SHA.test(value);

function parse(line: string): Record<string, unknown> {
  const value: unknown = JSON.parse(line);
  if (!isRecord(value) || typeof value.t !== "string") throw new Error(`not a frame: ${line.slice(0, 80)}`);
  return value;
}

const isSeq = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isName = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(value);
const PHASES_OF_JOB = new Set<unknown>(["preparing", "running", "finished"]);
const isJobPhase = (value: unknown): value is JobPhase => PHASES_OF_JOB.has(value);

/** Splits a line into a control line or a numbered run frame. */
function numbered<F>(line: string, decode: (frame: Record<string, unknown>) => F): Numbered<F> | Link {
  const frame = parse(line);
  switch (frame.t) {
    case "hello":
      if (frame.n === undefined && isSeq(frame.seen) && isName(frame.client) && (frame.tail === undefined || isSeq(frame.tail))) {
        return frame.tail === undefined ? { t: "hello", seen: frame.seen, client: frame.client } : { t: "hello", seen: frame.seen, client: frame.client, tail: frame.tail };
      }
      throw new Error("bad hello");
    case "ack":
      if (isSeq(frame.n) && (frame.run === undefined || typeof frame.run === "string")) return frame.run === undefined ? { t: "ack", n: frame.n } : { t: "ack", n: frame.n, run: frame.run };
      throw new Error("bad ack");
    case "attached":
      if (isName(frame.run) && isSeq(frame.startedAt) && isJobPhase(frame.phase) && typeof frame.trimmed === "boolean") {
        return { t: "attached", run: frame.run, startedAt: frame.startedAt, phase: frame.phase, trimmed: frame.trimmed };
      }
      throw new Error("bad attached");
    case "left":
      if (isSeq(frame.followers)) return { t: "left", followers: frame.followers };
      throw new Error("bad left");
    case "down":
      if (typeof frame.detail === "string") return { t: "down", detail: frame.detail };
      throw new Error("bad down");
    case "gone":
      if (frame.why === "unknown" || frame.why === "restarted") return { t: "gone", why: frame.why };
      if (frame.why === "stopped" && typeof frame.detail === "string") return { t: "gone", why: "stopped", detail: frame.detail };
      throw new Error("bad gone");
  }
  const { n, ...rest } = frame;
  if (!Number.isSafeInteger(n) || (n as number) < 1) throw new Error(`unnumbered frame: ${String(frame.t)}`);
  return { n: n as number, frame: decode(rest) };
}

export const decodeToBox = (line: string): Numbered<ToBox> | Link => numbered(line, toBox);
export const decodeFromBox = (line: string): Numbered<FromBox> | Link => numbered(line, fromBox);

const isMs = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

function isLifetime(value: unknown): value is Lifetime {
  if (!isRecord(value)) return false;
  if (value.kind === "result") return isMs(value.ceilingMs) && isMs(value.stallMs);
  return value.kind === "service" && isMs(value.orphanMs);
}

const isStayOn = (value: unknown): value is StayOn => isRecord(value) && Array.isArray(value.argv) && value.argv.length > 0 &&
  value.argv.every((arg) => typeof arg === "string") && isMs(value.everyMs) && isMs(value.idleMs);

const isPackRemote = (value: unknown): value is PackRemote =>
  isRecord(value) && typeof value.apiUrl === "string" && typeof value.token === "string" && (value.mode === "rw" || value.mode === "r");

function isRunRequest(run: unknown): run is RunRequest {
  return isRecord(run) && isName(run.repoKey) && isName(run.key) && isSha(run.state) && isSha(run.tree)
    && (run.upstream === null || isSha(run.upstream)) && typeof run.home === "string"
    && typeof run.cwd === "string" && (run.cwd === "" || safePath(run.cwd))
    && Array.isArray(run.argv) && run.argv.length > 0 && run.argv.every((arg) => typeof arg === "string")
    && isJobKey(run.job) && (run.stayOn === null || isStayOn(run.stayOn)) && (run.packs === null || isPackRemote(run.packs))
    && isRecord(run.needs) && isLifetime(run.needs.lifetime);
}

function toBox(frame: Record<string, unknown>): ToBox {
  if (frame.t === "start" && isRunRequest(frame.run)) return { t: "start", run: frame.run };
  if (frame.t === "pushed" && isSha(frame.state) && typeof frame.ref === "string" && /^refs\/vs\/[A-Za-z0-9._/-]+$/.test(frame.ref)) return { t: "pushed", state: frame.state, ref: frame.ref };
  if (frame.t === "stdin" && typeof frame.data === "string") return { t: "stdin", data: frame.data };
  if (frame.t === "stdin-end") return { t: "stdin-end" };
  if (frame.t === "token" && (frame.token === null || typeof frame.token === "string")) return { t: "token", token: frame.token };
  if (frame.t === "signal" && (frame.name === "SIGINT" || frame.name === "SIGTERM")) return { t: "signal", name: frame.name };
  if (frame.t === "detach") return { t: "detach" };
  if (frame.t === "bye") return { t: "bye" };
  throw new Error(`unexpected frame from client: ${String(frame.t)}`);
}

const PHASES = new Set<string>(["seeding", "worktree", "setup", "provision", "start", "waiting"]);

function fromBox(frame: Record<string, unknown>): FromBox {
  switch (frame.t) {
    case "need": if (isSha(frame.state) && typeof frame.repo === "string") return { t: "need", state: frame.state, repo: frame.repo }; break;
    case "ask-token": return { t: "ask-token" };
    case "phase": if (typeof frame.phase === "string" && PHASES.has(frame.phase) && typeof frame.detail === "string") return frame as unknown as FromBox; break;
    case "out": case "err": if (typeof frame.data === "string") return { t: frame.t, data: frame.data }; break;
    case "port": if (Number.isInteger(frame.port) && typeof frame.open === "boolean") return { t: "port", port: frame.port as number, open: frame.open }; break;
    case "synced": if (isSha(frame.state)) return { t: "synced", state: frame.state }; break;
    case "stay-on": if ((frame.by === "self" || frame.by === "laptop") && typeof frame.why === "string") return { t: "stay-on", by: frame.by, why: frame.why }; break;
    case "result": if (isSha(frame.base) && isSha(frame.result) && typeof frame.ref === "string") return { t: "result", base: frame.base, result: frame.result, ref: frame.ref }; break;
    case "exit": if (isRecord(frame.record) && Number.isInteger(frame.record.exitCode)) return frame as unknown as FromBox; break;
    case "fatal": if (typeof frame.message === "string") return { t: "fatal", message: frame.message }; break;
  }
  throw new Error(`unexpected frame from box: ${String(frame.t)}`);
}

export const MAX_LINE_BYTES = 16 * 1024 * 1024;

/** Splits a byte stream into lines and hands each complete one to `onLine`. */
export function lineReader(onLine: (line: string) => void, options: { maxLength?: number; onOverflow?: (error: Error) => void } = {}): (chunk: Buffer | string) => void {
  const maxLength = options.maxLength ?? MAX_LINE_BYTES;
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let overflowed = false;
  return (chunk) => {
    if (overflowed) return;
    pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
    // Scan by offset and slice the remainder once, so a chunk of many small
    // lines stays linear instead of copying the suffix for every line.
    let start = 0;
    let handlerError: unknown;
    let handlerThrew = false;
    let overflowError: Error | undefined;
    let newline = pending.indexOf("\n", start);
    while (newline >= 0) {
      if (newline - start > maxLength) {
        overflowError = new Error(`wire line exceeds ${maxLength} character limit`);
        break;
      }
      const line = pending.slice(start, newline);
      // Consume the line before handing it over: a handler that throws must
      // not leave it, and every line before it in this chunk, to be replayed
      // when the next chunk arrives. Lines after it in this chunk are still
      // delivered now, not held until another chunk happens to arrive; the
      // first handler error is rethrown once the chunk is drained.
      start = newline + 1;
      if (line.trim()) {
        try { onLine(line); } catch (error) {
          if (!handlerThrew) { handlerThrew = true; handlerError = error; }
        }
      }
      newline = pending.indexOf("\n", start);
    }
    if (overflowError) {
      overflowed = true;
      pending = "";
      if (options.onOverflow) options.onOverflow(overflowError);
      if (handlerThrew) throw handlerError;
      if (!options.onOverflow) throw overflowError;
      return;
    }
    pending = pending.slice(start);
    if (pending.length > maxLength) {
      overflowed = true;
      pending = "";
      const error = new Error(`wire line exceeds ${maxLength} character limit`);
      if (options.onOverflow) options.onOverflow(error);
      if (handlerThrew) throw handlerError;
      if (!options.onOverflow) throw error;
      return;
    }
    if (handlerThrew) throw handlerError;
  };
}
