// The run session between the client and the box agent: one JSON object per
// line, client to box (ToBox) and box to client (FromBox). A run outlives any
// one ssh link: every run frame carries a per-direction number `n`, each side
// keeps what the other has not acknowledged, and a new link resumes with
// `hello` and `ack` (Link). A link's end only detaches; `bye`, or LEASE_MS
// without a line from the client, ends the run. Shared by client.ts and box.ts.
import { StringDecoder } from "node:string_decoder";
import type { Requirements } from "./project.ts";

export type Sha = string;

export interface RunRequest {
  /** Digest of the agent files; must equal the box copy. */
  readonly agent: string;
  readonly repoKey: string;
  /** Names the box worktree's refs and state. */
  readonly key: string;
  /** Absolute worktree path, identical on the box when it can be. */
  readonly worktree: string;
  /** Command directory relative to the worktree ("" for the root). */
  readonly cwd: string;
  readonly origin: string | null;
  /** Used for the box's one seeding fetch from origin; never stored. */
  readonly originToken: string | null;
  readonly state: Sha;
  readonly head: Sha | null;
  /** The last result this worktree applied: its outputs are on the laptop though it never sends them. */
  readonly delivered: Sha | null;
  readonly argv: readonly string[];
  readonly script: string | null;
  readonly env: Readonly<Record<string, string>>;
  readonly needs: Requirements;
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
  /** The run's cgroup memory.peak, page cache included; 0 when the run had no scope. */
  readonly cgroupPeakBytes: number;
  readonly boxMemoryBytes: number;
  readonly endedAt: string;
}

export type ToBox =
  | { readonly t: "start"; readonly run: RunRequest }
  /** A state is in the box's repository under `ref`, which the box deletes once applied. */
  | { readonly t: "pushed"; readonly state: Sha; readonly ref: string }
  | { readonly t: "signal"; readonly name: "SIGINT" | "SIGTERM" }
  | { readonly t: "stdin"; readonly data: string }
  | { readonly t: "stdin-end" }
  /** The client is done with the run: stop whatever still runs, flush, close. */
  | { readonly t: "bye" };

/** Unnumbered, never replayed: opens a link and acknowledges frames. */
export type Link =
  /** First line of every link: the last box frame the client handled. */
  | { readonly t: "hello"; readonly seen: number }
  /** Client: the last box frame it handled. Box: the last client frame it applied, and its run. */
  | { readonly t: "ack"; readonly n: number; readonly run?: string }
  /** The box has no run by that id, and was not asked to start one. */
  | { readonly t: "gone" };

export interface Numbered<F> { readonly n: number; readonly frame: F }

/** How often a linked client acknowledges; also its keepalive. */
export const PING_MS = 15_000;
/** A run whose client has said nothing for this long is cancelled. */
export const LEASE_MS = Number(process.env.VS_LEASE_MS ?? 240_000);

export type Phase = "seeding" | "worktree" | "setup" | "provision" | "waiting";

export type FromBox =
  | { readonly t: "need"; readonly state: Sha; readonly repo: string }
  | { readonly t: "phase"; readonly phase: Phase; readonly detail: string }
  | { readonly t: "out" | "err"; readonly data: string }
  | { readonly t: "port"; readonly port: number; readonly open: boolean }
  | { readonly t: "synced"; readonly state: Sha }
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

/** Splits a line into a control line or a numbered run frame. */
function numbered<F>(line: string, decode: (frame: Record<string, unknown>) => F): Numbered<F> | Link {
  const frame = parse(line);
  switch (frame.t) {
    case "hello":
      if (frame.n === undefined && isSeq(frame.seen)) return { t: "hello", seen: frame.seen };
      throw new Error("bad hello");
    case "ack":
      if (isSeq(frame.n) && (frame.run === undefined || typeof frame.run === "string")) return frame.run === undefined ? { t: "ack", n: frame.n } : { t: "ack", n: frame.n, run: frame.run };
      throw new Error("bad ack");
    case "gone":
      return { t: "gone" };
  }
  const { n, ...rest } = frame;
  if (!Number.isSafeInteger(n) || (n as number) < 1) throw new Error(`unnumbered frame: ${String(frame.t)}`);
  return { n: n as number, frame: decode(rest) };
}

export const decodeToBox = (line: string): Numbered<ToBox> | Link => numbered(line, toBox);
export const decodeFromBox = (line: string): Numbered<FromBox> | Link => numbered(line, fromBox);

function toBox(frame: Record<string, unknown>): ToBox {
  if (frame.t === "start" && isRecord(frame.run) && isSha(frame.run.state) && Array.isArray(frame.run.argv)) return frame as unknown as ToBox;
  if (frame.t === "pushed" && isSha(frame.state) && typeof frame.ref === "string" && /^refs\/vs\/[A-Za-z0-9._/-]+$/.test(frame.ref)) return { t: "pushed", state: frame.state, ref: frame.ref };
  if (frame.t === "stdin" && typeof frame.data === "string") return { t: "stdin", data: frame.data };
  if (frame.t === "stdin-end") return { t: "stdin-end" };
  if (frame.t === "signal" && (frame.name === "SIGINT" || frame.name === "SIGTERM")) return { t: "signal", name: frame.name };
  if (frame.t === "bye") return { t: "bye" };
  throw new Error(`unexpected frame from client: ${String(frame.t)}`);
}

const PHASES = new Set<string>(["seeding", "worktree", "setup", "provision", "waiting"]);

function fromBox(frame: Record<string, unknown>): FromBox {
  switch (frame.t) {
    case "need": if (isSha(frame.state) && typeof frame.repo === "string") return { t: "need", state: frame.state, repo: frame.repo }; break;
    case "phase": if (typeof frame.phase === "string" && PHASES.has(frame.phase) && typeof frame.detail === "string") return frame as unknown as FromBox; break;
    case "out": case "err": if (typeof frame.data === "string") return { t: frame.t, data: frame.data }; break;
    case "port": if (Number.isInteger(frame.port) && typeof frame.open === "boolean") return { t: "port", port: frame.port as number, open: frame.open }; break;
    case "synced": if (isSha(frame.state)) return { t: "synced", state: frame.state }; break;
    case "result": if (isSha(frame.base) && isSha(frame.result) && typeof frame.ref === "string") return { t: "result", base: frame.base, result: frame.result, ref: frame.ref }; break;
    case "exit": if (isRecord(frame.record) && Number.isInteger(frame.record.exitCode)) return frame as unknown as FromBox; break;
    case "fatal": if (typeof frame.message === "string") return { t: "fatal", message: frame.message }; break;
  }
  throw new Error(`unexpected frame from box: ${String(frame.t)}`);
}

/** Splits a byte stream into lines and hands each complete one to `onLine`. */
export function lineReader(onLine: (line: string) => void): (chunk: Buffer | string) => void {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  return (chunk) => {
    pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let offset = 0;
    let newline = pending.indexOf("\n", offset);
    while (newline >= 0) {
      const line = pending.slice(offset, newline);
      offset = newline + 1;
      if (line.trim()) onLine(line);
      newline = pending.indexOf("\n", offset);
    }
    if (offset > 0) pending = pending.slice(offset);
  };
}
