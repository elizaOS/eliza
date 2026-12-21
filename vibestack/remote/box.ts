// The box agent. Each ssh link runs `node ~/.vibestack/agent/<digest>/box.ts
// run <runId> [new]`, a relay between its stdio and the run's socket. The run
// itself belongs to a detached owner (`box.ts own <runId>`) that outlives any
// link, so a dropped connection only detaches. Runs on Linux boxes.
//
// Layout on the box:
//   ~/.vibestack/repos/<repoKey>.git     bare repository; every worktree of the repo shares its objects
//   <same absolute path as the laptop>   the worktree (falls back to ~/vs/<key>)
//   ~/.vibestack/state/<key>/            private snapshot index, setup record, start mark, owned path, lock, the files it holds (at.json)
//   <laptop home>/.vibestack-depot       stores every worktree shares (depot.ts; else ~/.vibestack/depot)
//   ~/.vibestack/reservations/<run>.json memory admission
//   ~/.vibestack/runs.jsonl              one RunRecord per run
//   ~/.vibestack/runs/<run>.sock         the run owner's socket while the run lasts (.log: its stderr)
//   ~/.vibestack/runs/<run>/             the job: its state and journal (job.ts)
//   ~/.vibestack/stopped/<run>           why a job the box stopped and forgot is gone
//   ~/.vibestack/box                     the name this box's client calls it (adopt.ts)
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { flushCompileCache } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { adoptImage, boxFacts, seal, sealRequest } from "./adopt.ts";
import { depotEnv, depotPaths, linkTurboCache, openDepot, turboCache, upkeep } from "./depot.ts";
import {
  BOAT_ON, bootId, buryJob, claimJob, collected, epitaph, findJob, forgetJob, isLive, jobDir, jobsOf, judge, keepOn, LISTENER_MS, moveWorktree, openJournal, OWED_MS, PREPARE_MS, readJob, runs, runsDir,
  stallCpuMs, stopJob, stopWhy, superseded, sweepJobs, worktreeAt, writeJob,
  type JobInfo, type Journal, type Lifetime, type Replacing, type StopReason, type StopWhy,
} from "./job.ts";
import { appendJsonlRotated, withLock as lockAt, writeAtomically } from "./lock.ts";
import { refused, type PackRemote } from "./packs.ts";
import { ensureNode, prepare, restored } from "./prepare.ts";
import { admitsRun, BOX_SHARE, heldByRuns, isOutput, oomAdvice, returnsToLaptop, spareLimit, workingSet, type Requirements } from "./project.ts";
import { applyDelta, git, IDENTITY, overlay, safePath, snapshot, withAdded, type PathDelta } from "./tree.ts";
import { around, pullPool, seedPool } from "./warm.ts";
import {
  decodeToBox, encode, isJobKey, LEASE_MS, lineReader, PING_MS, type FromBox, type JobKey, type Link, type Outcome, type RunRecord, type RunRequest, type Sha, type StayOn, type ToBox,
} from "./wire.ts";

const HOME = os.homedir();
const ROOT = path.join(HOME, ".vibestack");
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MEMORY_WAIT_MS = Number(process.env.VS_MEMORY_WAIT_MS ?? 10 * 60_000);
const WATCH_RESERVATION = 2 * 1024 ** 3;
const PATH = [path.join(ROOT, "node", "bin"), path.join(HOME, ".local", "bin"), process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"].join(":");
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** The run this process owns; frames go through it to whichever link is attached. */
let active: Session | null = null;
/** What a finished run still does for later ones (sharing spec results, trimming the depot); the owner outlives its client by this. */
let lingering: Promise<unknown> = Promise.resolve();
const send = (frame: FromBox): void => { active?.send(frame); };
const say = (text: string): void => { active?.say(text); };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const readTrimmed = (file: string) => { try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; } };
/**
 * Everything a command started, by the session the box gave it: its session,
 * which spans the process groups task runners such as turbo give each task,
 * plus descendants that started sessions of their own (detached servers).
 */
function members(sid: number, table = processes()): Map<number, ProcessInfo> {
  const out = new Map([...table].filter(([pid, p]) => p.sid === sid || pid === sid));
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, p] of table) if (!out.has(pid) && out.has(p.ppid)) { out.set(pid, p); grew = true; }
  }
  return out;
}

const killGroup = (sid: number, signal: NodeJS.Signals) => {
  const groups = new Set([sid, ...[...members(sid).values()].map((p) => p.pgrp)]);
  for (const pgid of groups) { try { process.kill(-pgid, signal); } catch { /* gone */ } }
};

// ------------------------------------------------------------- session

/** A link that takes no output for this long is stalled: drop it, the client reconnects and replays. */
const STALL_MS = 60_000;
/** A linked client acknowledges every PING_MS: one silent for this long is gone, whatever its connection says. */
const SILENT_MS = 8 * PING_MS;
/** How long an owner whose command ended keeps the box on for its linked clients to fetch the result. */
const LINGER_MS = 15 * 60_000;
/** How long a start waits for the jobs it replaced to end, so their ports and memory are free. */
const REPLACE_WAIT_MS = 30_000;
/** How long a fetch from origin waits for its client's token before it goes without one. */
const TOKEN_WAIT_MS = 30_000;
/** Linux counts a process's CPU time in ticks of 10 ms. */
const TICK_MS = 10;
/** How often an owner judges its job. */
const CHECK_MS = Math.min(5000, Math.max(50, LEASE_MS / 4));
/** A check that comes this much later than due finds the box was suspended (a stop and resume that kept its memory), not idle. */
const SUSPENDED_MS = 12 * CHECK_MS;
/** A scoped command that fails within this long may never have started: the box went down under it. */
const SCOPE_FAILS_MS = 10_000;
/** Until the start frame arrives only the unconfirmed rule and the bound on preparing apply. */
const STARTING: Lifetime = { kind: "result", ceilingMs: Infinity, stallMs: Infinity };

const minutes = (ms: number) => Math.round(ms / 60_000);

/** The vibestack.json key that sets `name` for this run's command, and the one for every command. */
const settingOf = (run: RunRequest | null, name: "timeoutMinutes" | "stallMinutes" | "memoryGb") =>
  (run?.script ? `remote.commands.${run.script}.${name}, or remote.${name} for every command,` : `remote.${name}`);

/** What to say when the kernel killed a process of `run` for memory, at its own `limit` or because the slice filled. */
const oomNote = (run: RunRequest, cause: "limit" | "slice", limit: number) =>
  oomAdvice({ command: `\`${run.argv.join(" ")}\``, cause, limitBytes: limit, requestedBytes: run.needs.memoryBytes, boxBytes: capacity(), key: settingOf(run, "memoryGb") });

/** The line a stopped run prints, for each reason the box stops one. */
export function stopLine(reason: StopReason | Exclude<StopWhy, "moved">, run: RunRequest | null): string {
  const lifetime = run?.needs.lifetime ?? STARTING;
  const stallMs = lifetime.kind === "result" ? lifetime.stallMs : Infinity;
  switch (reason) {
    case "orphaned": return lifetime.kind === "service"
      ? `no client for ${Math.round(lifetime.orphanMs / 3_600_000)} h; stopping it (remote.detachHours in vibestack.json)`
      : `no client confirmed this run within ${Math.round(LEASE_MS / 1000)}s; stopping it`;
    case "unclaimed": return `stopped before anything ran: it waited ${Math.round(LEASE_MS / 1000)}s for this worktree's files with no client connected`;
    case "preparing": return `stopped: the box was still preparing after ${minutes(PREPARE_MS)} minutes (setup, provision, the waits for this worktree and for memory); the command had not started`;
    case "ceiling": return `timed out after ${lifetime.kind === "result" ? minutes(lifetime.ceilingMs) : "?"} minutes; a longer limit is ${settingOf(run, "timeoutMinutes")} in vibestack.json`;
    case "stalled": return `stopped: nothing written and under ${Math.round(stallCpuMs(stallMs) / 1000)} s of CPU used in ${minutes(stallMs)} minutes; a longer wait is ${settingOf(run, "stallMinutes")} in vibestack.json`;
    case "listening": return `stopped: it listened on a port with no client connected and did nothing for ${minutes(Math.min(stallMs, LISTENER_MS))} minutes, as a server nobody can reach; `
      + `a server that should outlive its client is ${run?.script ? `remote.commands.${run.script}.watch` : "a command with `watch`"} in vibestack.json`;
    case "cancelled": return "cancelled by `vibestack-remote cancel`";
    case "superseded": return `stopped: a newer start of \`${run?.argv.join(" ") ?? ""}\` in this worktree replaced it`;
  }
}

/** One ssh link of a client: where it is in the journal, and whether it takes what it is sent. */
interface FollowerLink {
  readonly socket: net.Socket;
  /** The last journal frame handed to this link. */
  cursor: number;
  /** Until this link has caught up: show only the newest lines of the output written before it came. */
  tail: number | undefined;
  /** The link's buffer is full; writing resumes on 'drain'. */
  draining: boolean;
  lastDrain: number;
}

/** One client of a job, across its links. Several follow one job, each from its own place in the journal. */
interface Follower {
  readonly client: string;
  /** The last frame of this client applied. */
  heard: number;
  /** The last client frame number acknowledged back to this client. */
  acked: number;
  /** It has acknowledged the job: only then do its signals and its bye count. */
  confirmed: boolean;
  /** It has the job's exit (`bye`), left the job to go on and may be back for it (`detach`), or cancelled it while others follow it (`cancel`). */
  done: "bye" | "detach" | "cancel" | null;
  link: FollowerLink | null;
  /** When it was last heard from, or its link closed. */
  lastSeenAt: number;
  /** It acknowledged the exit frame: when its link closes without a detach, it took the exit, whether or not its bye came. */
  tookExit?: boolean;
}

/**
 * One job, whichever clients and ssh links currently carry it. A signal or a
 * cancel that arrives during seeding, setup or admission is never lost, and
 * nothing that runs the user's commands starts before a client has
 * acknowledged the job. Only a client that has acknowledged the job stops it,
 * and only when no other client follows it: one that joined another client's
 * job and left before it heard so changes nothing. Its frames go to the
 * journal; each linked client reads them from its own cursor.
 */
class Session {
  readonly runId: string;
  readonly startedAt = Date.now();
  readonly journal: Journal;
  run: RunRequest | null = null;
  cancelled = false;
  /** Nobody can want this job's result: it is forgotten when the owner leaves. */
  discard = false;
  /** Why the box stopped a job it forgets: left for a client that comes back for it by its id. */
  epitaph: string | null = null;
  /** Resolves when the box's last stay-on renewal for this job is over. */
  stayedOn: Promise<void> = Promise.resolve();
  /** The job waits for a client to push this worktree's files. */
  needsClient = false;
  /** The command's processes listen on a TCP port: sampled while no client is linked. */
  listening = false;
  pendingSignals: NodeJS.Signals[] = [];
  stdin: Buffer[] = [];
  stdinEnded = false;
  child: ChildProcess | null = null;
  readonly children = new Set<number>();
  onPushed: (state: Sha, ref: string) => void = () => undefined;
  /** The client's token for this job's fetches from origin, once it has sent one; kept in this process only. */
  originToken: string | null = null;
  private onToken: (token: string | null) => void = () => undefined;
  /** Resolves when the run is cancelled, for racing against waits. */
  readonly whenCancelled: Promise<void>;
  /** Resolves on a client's first acknowledgement. */
  readonly confirmed: Promise<void>;
  /** Resolves when the job is over and no client still wants its owner: each has the exit, left, or lingered too long. */
  readonly released: Promise<void>;
  private readonly tick: NodeJS.Timeout;
  private startWaiter: ((run: RunRequest | null) => void) | null = null;
  private markCancelled: () => void = () => undefined;
  private markConfirmed: () => void = () => undefined;
  private markReleased: () => void = () => undefined;
  private isConfirmed = false;
  private phase: "preparing" | "running" = "preparing";
  private commandAt: number | null = null;
  private exitCode: number | null = null;
  private servedAt: number | null = null;
  /** When a client took the job's exit, and how many others may still come back for it. */
  private collectedAt: number | null = null;
  /** The journal number of the exit frame, once it is written. */
  private exitN: number | null = null;
  private owed = 0;
  private closed = false;
  private movedTold = false;
  /** The client that started the job: the one whose input the command reads. */
  private starter: string | null = null;
  private readonly followers = new Map<string, Follower>();
  private lastProgressAt = Date.now();
  private lastCheckAt = Date.now();
  /** The time the box spent suspended since the job started: no client, command or clock of the job's ran in it. */
  private suspendedMs = 0;
  /** The CPU ticks the job's processes had used at the last sample, and those gained since its last progress. */
  private cpu = 0;
  private cpuGained = 0;

  constructor(runId: string) {
    this.runId = runId;
    this.journal = openJournal(jobDir(runId));
    this.whenCancelled = new Promise((resolve) => { this.markCancelled = resolve; });
    this.confirmed = new Promise((resolve) => { this.markConfirmed = resolve; });
    this.released = new Promise((resolve) => { this.markReleased = resolve; });
    // Checked after pending I/O: a tick delayed by a blocked loop must not
    // count the client's queued, unread lines as silence.
    this.tick = setInterval(() => setImmediate(() => this.check()), CHECK_MS);
    this.save();
  }

  /** A client's link carries the job now. */
  get linked(): boolean { return [...this.followers.values()].some((follower) => follower.link); }

  send(frame: FromBox) {
    if (this.closed) return;
    const n = this.journal.append(frame);
    if (frame.t === "exit") {
      this.exitCode = frame.record.exitCode;
      this.exitN = n;
    }
    for (const follower of this.followers.values()) this.pump(follower);
  }

  /** A line of the runner's own: never the job's progress. */
  say(text: string) { this.send({ t: "err", data: Buffer.from(text).toString("base64") }); }

  /** What the job's own processes wrote, on either stream: with CPU time, its only progress. */
  output(stream: "out" | "err", chunk: Buffer) {
    this.progressed();
    this.send({ t: stream, data: chunk.toString("base64") });
  }

  /** Takes a new connection from a relay; it carries the job for the client that says hello on it. */
  attach(socket: net.Socket) {
    let follower: Follower | null = null;
    socket.on("error", () => undefined);
    // A relay never half-closes: its end means its client is gone, even while the job writes nothing.
    socket.on("end", () => socket.destroy());
    socket.on("close", () => { if (follower?.link?.socket === socket) this.unlink(follower); });
    socket.on("data", lineReader((line) => {
      if (socket.destroyed) return;
      let message: ReturnType<typeof decodeToBox>;
      try { message = decodeToBox(line); } catch { socket.destroy(); return; }
      if (!("frame" in message) && message.t === "hello") { follower = this.hello(socket, message); return; }
      if (follower?.link?.socket !== socket) { socket.destroy(); return; }
      follower.lastSeenAt = Date.now();
      if ("frame" in message) {
        if (message.n <= follower.heard) return;
        if (message.n > follower.heard + 1) { socket.destroy(); return; }
        follower.heard = message.n;
        this.apply(follower, message.frame);
        if (follower.heard - follower.acked >= 32) {
          follower.acked = follower.heard;
          socket.write(encode({ t: "ack", n: follower.heard, run: this.runId }));
        }
        return;
      }
      if (message.t === "ack") {
        follower.confirmed = true;
        this.isConfirmed = true;
        this.markConfirmed();
        if (this.exitN !== null && message.n >= this.exitN) follower.tookExit = true;
        follower.acked = follower.heard;
        socket.write(encode({ t: "ack", n: follower.heard, run: this.runId }));
        return;
      }
      socket.destroy();
    }, { onOverflow: () => socket.destroy() }));
  }

  /** Asks the client for a token to fetch origin with; null when it has none, or says nothing for TOKEN_WAIT_MS. */
  askToken(): Promise<string | null> {
    const answered = new Promise<string | null>((resolve) => { this.onToken = resolve; });
    this.send({ t: "ask-token" });
    return Promise.race([answered, this.whenCancelled.then(() => null), sleep(TOKEN_WAIT_MS).then(() => null)]);
  }

  firstRun(): Promise<RunRequest | null> {
    if (this.run || this.cancelled) return Promise.resolve(this.run);
    return new Promise((resolve) => { this.startWaiter = resolve; });
  }

  /**
   * Stops the job by its Lifetime, a cancel or a newer start, saying why. A check stopped for what it did
   * itself (too long, nothing, a server nobody reaches) is kept for the next client: that explains why there
   * is no result. Any other is forgotten, and its line left for a client that comes back for it.
   */
  stop(reason: StopReason | Exclude<StopWhy, "moved">) {
    if (this.cancelled || this.servedAt !== null) return;
    const line = stopLine(reason, this.run);
    if (reason !== "ceiling" && reason !== "stalled" && reason !== "preparing" && reason !== "listening") {
      this.discard = true;
      this.epitaph = line;
    }
    this.say(`[remote] ${line}\n`);
    this.cancel();
  }

  /** Another command moved the worktree to other files: the job says so once and goes on, followed or not. */
  moved() {
    if (this.movedTold || this.cancelled || this.servedAt !== null) return;
    this.movedTold = true;
    this.say("[remote] another command moved this worktree to other files on the box: this run goes on, on a mix of both, and the files it writes are not brought back\n");
  }

  /** The box is shutting down under the job: every client is told so, in place of a result, and nothing is kept. */
  down(detail: string) {
    this.discard = true;
    this.cancel();
    for (const follower of this.followers.values()) follower.link?.socket.end(encode({ t: "down", detail }));
  }

  /** Stops whatever runs for this session; later steps see `cancelled` and do not start. */
  cancel() {
    if (this.cancelled) return;
    this.cancelled = true;
    this.markCancelled();
    this.startWaiter?.(null);
    // The groups outlive their leaders, which leave `children` on exit.
    const groups = [...this.children];
    for (const pgid of groups) killGroup(pgid, "SIGTERM");
    setTimeout(() => { for (const pgid of groups) killGroup(pgid, "SIGKILL"); }, 5000).unref();
  }

  signal(name: NodeJS.Signals) {
    if (this.children.size === 0) { this.pendingSignals.push(name); this.cancel(); return; }
    for (const pgid of this.children) killGroup(pgid, name);
  }

  /** The command runs: what `vibestack-remote runs` and an attaching client are told, and where its `timeoutMinutes` start. */
  running() {
    this.phase = "running";
    this.commandAt = Date.now();
    this.progressed();
    this.save();
  }

  /**
   * The job is over on this side; the owner leaves once its clients are done or gone, keeping a check's
   * result on disk. A dev server that ended leaves nothing to collect: the next start runs it.
   */
  finished() {
    this.servedAt = Date.now();
    this.discard ||= this.run?.needs.lifetime.kind === "service";
    this.save();
    this.maybeRelease();
  }

  /** Flushes the last frames to every link, then closes them. */
  close(): Promise<void> {
    clearInterval(this.tick);
    this.closed = true;
    const links = [...this.followers.values()].flatMap((follower) => (follower.link ? [follower.link.socket] : []));
    return Promise.all(links.map((link) => new Promise<void>((resolve) => { link.end(resolve); setTimeout(resolve, 5000).unref(); }))).then(() => undefined);
  }

  /** Spawns in its own process group, tracked so cancel reaches it. */
  spawnTracked(command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; stdin: boolean }): ChildProcess {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: true, stdio: [options.stdin ? "pipe" : "ignore", "pipe", "pipe"] });
    // A command that cannot start (missing program or directory) is the caller's to report, never a crash.
    child.on("error", () => undefined);
    const pgid = child.pid;
    if (pgid) {
      this.children.add(pgid);
      child.on("exit", () => this.children.delete(pgid));
    }
    if (options.stdin) {
      child.stdin!.on("error", () => undefined);
      this.child = child;
      for (const chunk of this.stdin.splice(0)) child.stdin!.write(chunk);
      if (this.stdinEnded) child.stdin!.end();
    }
    return child;
  }

  /**
   * A client opens a link: its newer link retires its older one, and a client that did not start the job
   * joins it beside the others, from the frame it saw last, or from the newest `tail` lines of what was written before it came.
   */
  private hello(socket: net.Socket, { seen, client, tail }: Extract<Link, { t: "hello" }>): Follower {
    this.starter ??= client;
    const follower = this.followers.get(client) ?? { client, heard: 0, acked: 0, confirmed: false, done: null, link: null, lastSeenAt: Date.now() };
    this.followers.set(client, follower);
    if (follower.link && follower.link.socket !== socket) follower.link.socket.destroy();
    const joined = client !== this.starter;
    const cut = joined ? tail : undefined;
    follower.link = { socket, cursor: seen, tail: cut, draining: false, lastDrain: performance.now() };
    follower.lastSeenAt = Date.now();
    if (follower.done === "detach") follower.done = null;
    if (joined) {
      const phase = this.servedAt === null ? this.phase : "finished";
      socket.write(encode({ t: "attached", run: this.runId, startedAt: this.startedAt, phase, trimmed: cut !== undefined && this.journal.trims(seen, cut) }));
    }
    follower.acked = follower.heard;
    socket.write(encode({ t: "ack", n: follower.heard, run: this.runId }));
    this.save();
    this.pump(follower);
    return follower;
  }

  private apply(follower: Follower, frame: ToBox) {
    switch (frame.t) {
      case "start":
        if (this.run) break;
        this.run = frame.run;
        this.save();
        // boat's `self` (shuttingDown, restored) needs BOAT_ID, which a box's own shell does not always set: the run
        // names the sandbox it renews.
        if (frame.run.stayOn) {
          const sandbox = sandboxOf(frame.run.stayOn);
          if (sandbox && !process.env.BOAT_ID) process.env.BOAT_ID = sandbox;
          this.stayedOn = keepOn(frame.run.stayOn, this.released, (by, why) => this.send({ t: "stay-on", by, why }));
        }
        this.startWaiter?.(frame.run);
        break;
      case "pushed": this.onPushed(frame.state, frame.ref); break;
      case "signal":
        if (!follower.confirmed) break;
        if (this.followedBeside(follower)) this.leave(follower);
        else this.signal(frame.name);
        break;
      // The command reads its input once, from the client that started it: one that joined would feed it a second copy, or end it.
      case "stdin": if (follower.client === this.starter) this.toChild(Buffer.from(frame.data, "base64")); break;
      case "stdin-end": if (follower.client === this.starter) this.endStdin(); break;
      case "token":
        this.originToken = frame.token;
        this.onToken(frame.token);
        break;
      case "detach":
        follower.done = "detach";
        follower.link?.socket.end();
        break;
      case "bye":
        if (!follower.confirmed) break;
        if (this.servedAt !== null) {
          follower.done = "bye";
          this.collectedAt ??= Date.now();
          this.save();
          follower.link?.socket.end();
        } else if (this.followedBeside(follower)) this.leave(follower);
        else {
          follower.done = "bye";
          this.discard = true;
          this.cancel();
        }
        this.maybeRelease();
        break;
    }
  }

  /** How many other clients are linked to the job and mean to stay. */
  private followedBeside(follower: Follower): number {
    return [...this.followers.values()].filter((other) => other !== follower && other.link && other.done === null).length;
  }

  /** A client that cancels a job others follow only leaves it. */
  private leave(follower: Follower) {
    follower.done = "cancel";
    follower.link?.socket.end(encode({ t: "left", followers: this.followedBeside(follower) }));
  }

  private check() {
    const now = Date.now();
    const late = now - this.lastCheckAt - CHECK_MS;
    this.lastCheckAt = now;
    if (late > SUSPENDED_MS) this.resumed(late);
    for (const { link, lastSeenAt } of this.followers.values()) {
      if (link && ((link.draining && performance.now() - link.lastDrain > STALL_MS) || now - lastSeenAt > SILENT_MS)) link.socket.destroy();
    }
    if (this.servedAt !== null) {
      if (now - this.servedAt > LINGER_MS) this.markReleased();
      return;
    }
    if (this.cancelled) return;
    this.sampleProgress();
    const lifetime = this.run?.needs.lifetime ?? STARTING;
    const verdict = judge({
      startedAt: this.startedAt + this.suspendedMs, commandAt: this.commandAt, lastProgressAt: this.lastProgressAt, confirmed: this.isConfirmed, linked: this.linked,
      lastClientAt: Math.max(this.startedAt + this.suspendedMs, ...[...this.followers.values()].map((follower) => follower.lastSeenAt)),
      needsClient: this.needsClient, listening: this.listening,
    }, lifetime, now);
    if (verdict.kind === "stop") this.stop(verdict.reason);
  }

  /** The box was suspended for `ms`: the job's clocks skip that time, so the first check after a resume finds it neither idle, stalled nor over its ceiling for it. */
  private resumed(ms: number) {
    this.suspendedMs += ms;
    if (this.commandAt !== null) this.commandAt += ms;
    this.lastProgressAt += ms;
    for (const follower of this.followers.values()) follower.lastSeenAt += ms;
  }

  private progressed() {
    this.lastProgressAt = Date.now();
    this.cpuGained = 0;
  }

  /**
   * Progress is what the job's own processes write (see output) and the CPU time they use, once it adds up
   * to `stallCpuMs` of the stall window: a hung process still ticks. A job with no process of its own waits
   * on the box or on its client, which is not a stall.
   */
  private sampleProgress() {
    const lifetime = this.run?.needs.lifetime ?? STARTING;
    const table = processes();
    let cpu = 0;
    for (const sid of this.children) for (const p of members(sid, table).values()) cpu += p.cpu;
    this.cpuGained += Math.max(0, cpu - this.cpu);
    this.cpu = cpu;
    if (this.children.size === 0 || (lifetime.kind === "result" && this.cpuGained * TICK_MS >= stallCpuMs(lifetime.stallMs))) this.progressed();
  }

  private unlink(follower: Follower) {
    follower.link = null;
    follower.lastSeenAt = Date.now();
    if (follower.tookExit && follower.confirmed && follower.done === null) {
      follower.done = "bye";
      this.collectedAt ??= Date.now();
    }
    this.save();
    this.maybeRelease();
  }

  /**
   * The owner leaves a finished job once no linked client still waits for its exit. The job is forgotten
   * when a client took the exit and no other is owed it: one whose link dropped, or that detached, less than
   * OWED_MS ago comes back for it by its id and finds it on disk; the same command run again runs anew.
   */
  private maybeRelease() {
    if (this.servedAt === null) return;
    const followers = [...this.followers.values()];
    if (followers.some((follower) => follower.link && follower.done !== "bye")) return;
    this.owed = followers.filter((follower) => follower.confirmed && (follower.done === null || follower.done === "detach") && Date.now() - follower.lastSeenAt < OWED_MS).length;
    this.discard ||= this.collectedAt !== null && this.owed === 0;
    this.save();
    this.markReleased();
  }

  /** Records the job for other processes, unless one of them has forgotten it (`vibestack-remote cancel` of a finished job). */
  private save() {
    if (this.closed || !fs.existsSync(jobDir(this.runId))) return;
    const run = this.run;
    const info: JobInfo | null = run && this.starter
      ? { job: run.job, key: run.key, cwd: run.cwd, script: run.script, argv: run.argv, tree: run.tree, kind: run.needs.lifetime.kind, client: this.starter }
      : null;
    writeJob(this.runId, this.servedAt === null
      ? { s: "live", startedAt: this.startedAt, pid: process.pid, boot: bootId(), phase: this.phase, linked: this.linked, info }
      : { s: "finished", startedAt: this.startedAt, at: this.servedAt, exitCode: this.exitCode, owed: this.owed, collectedAt: this.collectedAt, info });
  }

  /** Hands a client's link the journal frames after its cursor, as fast as it takes them. */
  private pump(follower: Follower) {
    const link = follower.link;
    if (!link || link.draining) return;
    // The tail cuts only what was written before the link came: frames written while it drains are all its.
    const entries = this.journal.read(link.cursor, link.tail);
    link.tail = undefined;
    for (const entry of entries) {
      link.cursor = entry.n;
      if (!link.socket.write(entry.line)) {
        link.draining = true;
        link.socket.once("drain", () => {
          if (follower.link !== link) return;
          link.draining = false;
          link.lastDrain = performance.now();
          this.pump(follower);
        });
        return;
      }
    }
    link.lastDrain = performance.now();
  }

  private toChild(data: Buffer) {
    if (this.child?.stdin && !this.child.stdin.destroyed) this.child.stdin.write(data);
    else this.stdin.push(data);
  }

  private endStdin() {
    this.stdinEnded = true;
    if (this.child?.stdin && !this.child.stdin.destroyed) this.child.stdin.end();
  }
}

// ------------------------------------------------------------- locking

/** Locks `<dir>/lock` for one machine's processes. */
const withLock = <T>(dir: string, body: () => T | Promise<T>) => lockAt(path.join(dir, "lock"), body);

// ------------------------------------------------------------- repository

const hasCommit = (bare: string, sha: Sha) => spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: bare }).status === 0;
const refValue = (cwd: string, ref: string) => {
  const out = spawnSync("git", ["rev-parse", "--verify", "-q", ref], { cwd, encoding: "utf8" });
  return out.status === 0 ? out.stdout.trim() : null;
};

/**
 * Makes the box's repository for `run` when it has none; true when this process did. It is made aside and
 * renamed into place, so two first runs at once never both write its config, and none sees it half made.
 */
async function ensureRepo(bare: string): Promise<boolean> {
  if (fs.existsSync(path.join(bare, "HEAD"))) return false;
  const init = async (dir: string) => {
    await git(dir, ["init", "-q", "--bare"]);
    await git(dir, ["config", "gc.auto", "0"]);
    await git(dir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  };
  const aside = `${bare}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.new`;
  fs.mkdirSync(aside, { recursive: true });
  try {
    await init(aside);
    fs.renameSync(aside, bare);
    return true;
  } catch {
    if (fs.existsSync(path.join(bare, "HEAD"))) return false;
    // What an older agent left half made: finished in place, as it would have.
    await init(bare);
    return true;
  } finally {
    fs.rmSync(aside, { recursive: true, force: true });
  }
}

/** The longest a fetch of origin may take; a stalled one is ended sooner, by git, after a minute under 1 kB/s. */
const FETCH_ORIGIN_MS = 20 * 60_000;

/**
 * Fetches origin's branches into the box's repository with a token the client sends for it, so history
 * that origin has reaches the box from origin and never over the laptop's link.
 */
async function fetchOrigin(session: Session, run: RunRequest, bare: string) {
  if (!run.origin || !/^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._/-]+$/.test(run.origin)) return;
  send({ t: "phase", phase: "seeding", detail: `fetching history from ${run.origin}` });
  const token = await session.askToken();
  const cancel = new AbortController();
  void session.whenCancelled.then(() => cancel.abort());
  const started = Date.now();
  try {
    const auth = githubCredConfig(token);
    await git(bare, [...auth.args, "fetch", "-q", "--no-tags", run.origin, "+refs/heads/*:refs/remotes/origin/*"], {
      env: { GIT_TERMINAL_PROMPT: "0", GIT_HTTP_LOW_SPEED_LIMIT: "1000", GIT_HTTP_LOW_SPEED_TIME: "60", ...auth.env },
      timeoutMs: FETCH_ORIGIN_MS, signal: cancel.signal,
    });
  } catch (error) {
    if (session.cancelled) return;
    const why = Date.now() - started >= FETCH_ORIGIN_MS ? `no end in ${FETCH_ORIGIN_MS / 60_000} minutes` : (error as Error).message.split("\n")[0];
    say(`[remote] could not fetch ${run.origin} (${why}); this machine uploads what the box lacks instead\n`);
  }
}

/**
 * The laptop's path when the box can host it, so error output names real
 * local files. A directory the agent did not create is never taken over.
 */
function worktreeDir(run: RunRequest, stateDir: string): string {
  const fallback = path.join(HOME, "vs", run.key);
  const wanted = path.resolve(run.worktree);
  const ownedFile = path.join(stateDir, "owned");
  const owned = fs.existsSync(ownedFile) ? fs.readFileSync(ownedFile, "utf8") : null;
  if (owned) return owned;
  let chosen = fallback;
  if (wanted === run.worktree && wanted !== "/" && wanted !== HOME) {
    try {
      fs.mkdirSync(path.dirname(wanted), { recursive: true });
      if (!fs.existsSync(wanted) || fs.readdirSync(wanted).length === 0) chosen = wanted;
    } catch { /* not writable: fall back */ }
  }
  fs.writeFileSync(ownedFile, chosen);
  return chosen;
}

/** A git lock this old, that no process has open, was left by a git that died, or by a box stopped in the middle of one. */
const STALE_GIT_LOCK_MS = 5 * 60_000;

/** When this boot of the box began (epoch ms); 0 where the kernel does not say. */
const bootedAt = () => Number(/^btime (\d+)$/m.exec(readText("/proc/stat"))?.[1] ?? 0) * 1000;

/** Whether a process has `file` open; false where there is no /proc to ask. */
function heldOpen(file: string): boolean {
  let pids: string[];
  try { pids = fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)); } catch { return false; }
  return pids.some((pid) => {
    try { return fs.readdirSync(`/proc/${pid}/fd`).some((fd) => fs.readlinkSync(`/proc/${pid}/fd/${fd}`) === file); } catch { return false; }
  });
}

/**
 * Removes the git locks a run of this worktree could trip on, when they are stale: the box worktree's index.lock,
 * and the ref locks of its refs and packed-refs in the repository. A lock from before this boot is stale; a newer
 * one only when it is old and no process has it open, as a git that a stop and resume kept alive still has.
 * Called under the worktree's lock, so no git of the runner's for this worktree holds one.
 */
function clearStaleGitLocks(bare: string, wt: string, key: string) {
  const locks: string[] = [path.join(bare, "packed-refs.lock")];
  try {
    const dotGit = path.join(wt, ".git");
    locks.push(path.join(fs.statSync(dotGit).isFile() ? path.resolve(wt, fs.readFileSync(dotGit, "utf8").replace(/^gitdir:\s*/, "").trim()) : dotGit, "index.lock"));
  } catch { /* no worktree yet */ }
  try {
    const refs = path.join(bare, "refs", "vs", key);
    for (const name of fs.readdirSync(refs, { recursive: true, encoding: "utf8" })) if (name.endsWith(".lock")) locks.push(path.join(refs, name));
  } catch { /* no refs yet */ }
  const booted = bootedAt();
  for (const lock of locks) {
    const mtimeMs = fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
    if (mtimeMs !== undefined && (mtimeMs < booted || (Date.now() - mtimeMs > STALE_GIT_LOCK_MS && !heldOpen(lock)))) fs.rmSync(lock, { force: true });
  }
}

/** Moves the box worktree to `state`, rewriting only the laptop's news. */
async function materialize(run: RunRequest, bare: string, wt: string, state: Sha) {
  const inRef = `refs/vs/${run.key}/in`;
  clearStaleGitLocks(bare, wt, run.key);
  if (!fs.existsSync(path.join(wt, ".git"))) {
    send({ t: "phase", phase: "worktree", detail: `checking out ${wt}` });
    await git(bare, ["worktree", "prune"]);
    fs.rmSync(wt, { recursive: true, force: true });
    await git(bare, ["worktree", "add", "-q", "--detach", "--force", wt, state]);
  } else {
    const base = refValue(bare, inRef);
    // The laptop never sends outputs back, so their absence there is not a deletion.
    if (base) await applyDelta(wt, base, state, "target-wins", undefined, (file) => run.needs.outputs.some((glob) => path.matchesGlob(file, glob)));
    else await git(wt, ["checkout", "-q", "-f", "--detach", state]);
  }
  await git(bare, ["update-ref", inRef, state]);
  // Show the laptop's HEAD with its edits as changes, as `git status` does there.
  const headFile = path.join(ROOT, "state", run.key, "head");
  if (run.head && hasCommit(bare, run.head) && readTrimmed(headFile) !== run.head) {
    await git(wt, ["update-ref", "--no-deref", "HEAD", run.head]);
    await git(wt, ["reset", "-q", run.head]);
    if (fs.existsSync(path.join(wt, ".gitmodules"))) {
      send({ t: "phase", phase: "worktree", detail: "updating submodules" });
      const auth = githubCredConfig(active?.originToken ?? null);
      const update = (depth: string[]) => git(wt, [...auth.args, "submodule", "update", "--init", "--recursive", ...depth], { env: { GIT_TERMINAL_PROMPT: "0", ...auth.env } });
      const failure = await update(["--depth", "1"]).then(() => null, () => update([]).then(() => null, (error: unknown) => error as Error));
      if (failure) {
        const lines = failure.message.split("\n").filter((line) => line.trim());
        say(`[remote] submodules not updated; the next run retries: ${lines.find((line) => /fatal|error/i.test(line)) ?? lines.at(-1)}\n`);
        return;
      }
    }
    fs.writeFileSync(headFile, run.head);
  }
}

const GITHUB_CRED_SCRIPT = "#!/bin/sh\n[ \"$1\" = get ] || exit 0\nprintf 'username=x-access-token\\npassword=%s\\n' \"$VS_GIT_TOKEN\"\n";

/** Scopes the client's GitHub token strictly to https://github.com via an atomically-installed credential helper. */
export function githubCredConfig(token: string | null, rootDir = ROOT): { readonly args: readonly string[]; readonly env: Readonly<Record<string, string>> } {
  if (!token) return { args: [], env: {} };
  const helper = path.join(rootDir, "github-cred.sh");
  const existing = (() => { try { return fs.readFileSync(helper, "utf8"); } catch { return ""; } })();
  if (existing !== GITHUB_CRED_SCRIPT) writeAtomically(helper, GITHUB_CRED_SCRIPT, { mode: 0o700 });
  const quoted = `'${helper.replaceAll("'", `'\\''`)}'`;
  return { args: ["-c", `credential.https://github.com.helper=!${quoted}`], env: { VS_GIT_TOKEN: token } };
}

// ------------------------------------------------------------- setup

/** Setup, provision and start commands get the run's limit, so an install cannot take the box down either. */
function runShell(session: Session, command: string, cwd: string, env: NodeJS.ProcessEnv, limit: number): Promise<number> {
  return new Promise((resolve) => {
    if (session.cancelled) { resolve(130); return; }
    const argv = canScope() ? inScope(limit, ["bash", "-c", command]) : ["bash", "-c", command];
    const child = session.spawnTracked(argv[0]!, argv.slice(1), { cwd, env, stdin: false });
    const forward = (chunk: Buffer) => session.output("err", chunk);
    child.stdout!.on("data", forward);
    child.stderr!.on("data", forward);
    child.on("error", () => resolve(127));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

// ------------------------------------------------------------- memory

function readNumber(file: string): number | null {
  try {
    const value = fs.readFileSync(file, "utf8").trim();
    return value === "max" ? null : Number(value);
  } catch { return null; }
}

/** Total memory this box may use: RAM, or the box's own cgroup limit when lower. */
export function capacity(): number {
  return Math.min(os.totalmem(), readNumber("/sys/fs/cgroup/memory.max") ?? Infinity);
}

/** A run admitted on the box: what it reserved (`bytes`) and, from newer boxes, the limit it asked for (`asked`). */
interface Reservation { pid: number; group?: number; boot?: string; bytes: number; asked?: number; worktree: string; argv: readonly string[]; started: number }

const reservations = () => path.join(ROOT, "reservations");
/** Runs waiting to be admitted, each `<run>.json` with what it would reserve and when it asked. */
const waitingRuns = () => path.join(ROOT, "waiting");

/** The runs still waiting whose agents still run, oldest first; the others' files are removed. */
function liveWaiters(): Array<{ runId: string; pid: number; bytes: number; started: number }> {
  fs.mkdirSync(waitingRuns(), { recursive: true });
  return fs.readdirSync(waitingRuns()).flatMap((name) => {
    const file = path.join(waitingRuns(), name);
    try {
      const waiter = JSON.parse(fs.readFileSync(file, "utf8")) as { pid: number; bytes: number; started: number };
      const runId = path.basename(name, ".json");
      if (runs(waiter.pid, runId)) return [{ ...waiter, runId }];
      fs.rmSync(file, { force: true });
    } catch { /* being written */ }
    return [];
  }).sort((a, b) => a.started - b.started || (a.runId < b.runId ? -1 : 1));
}

/** Pure. A reservation file as values admission and cleanup can trust, or null where it holds none. */
export function parseReservation(text: string): Reservation | null {
  let raw: { [key: string]: unknown };
  try { raw = JSON.parse(text) as typeof raw; } catch { return null; }
  if (!raw || typeof raw !== "object") return null;
  const { pid, group, boot, bytes, asked, worktree, argv, started } = raw;
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return null;
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null;
  if (typeof started !== "number" || !Number.isFinite(started) || started <= 0) return null;
  return {
    pid: pid as number,
    // A group cleanup may kill must name one session past init: 1 signals every process, a negative names a lone pid.
    ...(Number.isSafeInteger(group) && (group as number) > 1 ? { group: group as number } : {}),
    ...(typeof boot === "string" && boot ? { boot } : {}),
    bytes,
    ...(typeof asked === "number" && Number.isFinite(asked) && asked >= 0 ? { asked } : {}),
    worktree: typeof worktree === "string" ? worktree : "",
    argv: Array.isArray(argv) && argv.every((arg) => typeof arg === "string") ? argv as string[] : [],
    started,
  };
}

function liveReservations(): Array<Reservation & { runId: string }> {
  fs.mkdirSync(reservations(), { recursive: true });
  return fs.readdirSync(reservations()).flatMap((name) => {
    const file = path.join(reservations(), name);
    try {
      const reservation = parseReservation(fs.readFileSync(file, "utf8"));
      if (reservation && runs(reservation.pid, path.basename(name, ".json"))) return [{ ...reservation, runId: path.basename(name, ".json") }];
      // Its owner died with the command still running: stop the command too, unless a reboot reused the ids.
      if (reservation?.group && reservation.boot && reservation.boot === bootId()) killGroup(reservation.group, "SIGKILL");
      fs.rmSync(file, { force: true });
    } catch { /* being written */ }
    return [];
  });
}

const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);

/** The cgroup every run's scope sits in, and one run's scope. */
const sliceDir = () => {
  const user = os.userInfo();
  return path.join("/sys/fs/cgroup/user.slice", `user-${user.uid}.slice`, `user@${user.uid}.service`, ...SLICE_PATH);
};
const scopeDirOf = (runId: string) => path.join(sliceDir(), `vs-${runId}.scope`);

/** Whether anything but the cgroup at `own` has processes in the slice the runs share: another run, a setup, a test's agent. */
const othersInSlice = (own: string) => {
  const shared = path.join("/sys/fs/cgroup/user.slice", `user-${os.userInfo().uid}.slice`, `user@${os.userInfo().uid}.service`, "vs.slice");
  const inside = (dir: string): boolean => {
    let names: string[];
    try { names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && /\.(scope|slice)$/.test(e.name)).map((e) => e.name); } catch { return false; }
    return names.some((name) => {
      const child = path.join(dir, name);
      if (child === own) return false;
      if (own.startsWith(`${child}/`)) return inside(child);
      return /^populated 1$/m.test(readText(path.join(child, "cgroup.events")));
    });
  };
  return inside(shared);
};

/** What a cgroup holds that the kernel cannot take back; 0 where there is no such cgroup. */
const holdsIn = (dir: string) => {
  const current = readNumber(path.join(dir, "memory.current"));
  return current === null || !Number.isFinite(current) ? 0 : workingSet(current, readText(path.join(dir, "memory.stat")));
};

/** What `live` runs take of the share runs have, each its reservation or what its scope holds, with the slice's holding when `slice`. */
const heldBy = (live: readonly (Reservation & { runId: string })[], slice: boolean) =>
  heldByRuns(live.map((r) => ({ reserved: r.bytes, holds: holdsIn(scopeDirOf(r.runId)) })), slice ? holdsIn(sliceDir()) : 0);

/**
 * Once a run ended, gives each run still going what the box can now spare it. Limits only rise here, so no run is cut
 * below what it holds; a run's own monitor sees its new limit.
 */
async function raiseLimits() {
  if (!canScope()) return;
  await withLock(ROOT, () => {
    const live = liveReservations();
    for (const run of live) {
      if (run.asked === undefined) continue;
      const next = Math.floor(spareLimit(run.asked, ceiling(), heldBy(live.filter((other) => other.runId !== run.runId), false)));
      const now = readNumber(path.join(scopeDirOf(run.runId), "memory.max"));
      if (now === null || next <= now) continue;
      spawnSync("systemctl", ["--user", "set-property", "--runtime", `vs-${run.runId}.scope`, `MemoryMax=${next}`], { stdio: "ignore", timeout: 10_000 });
    }
  });
}

/**
 * Waits its turn, until what the live runs take (each its reservation or what it
 * holds, whichever is more) plus this reservation, and that of the run that has
 * waited longest, fits. A run alone with none ahead of it always starts. After MEMORY_WAIT_MS a run starts anyway, limited to the room left
 * (at least 1 GB), so it cannot push the runs already going out of memory.
 * Resolves with the time waited and the limit the run starts with.
 */
async function admit(session: Session, runId: string, reservation: Reservation, limit: number): Promise<{ waitedMs: number; limit: number }> {
  const started = Date.now();
  const total = ceiling();
  let granted = limit;
  let told = "";
  const waiting = path.join(waitingRuns(), `${runId}.json`);
  try {
  for (;;) {
    if (session.cancelled) return { waitedMs: Date.now() - started, limit };
    const admitted = await withLock(ROOT, () => {
      const live = liveReservations();
      const reserved = heldBy(live, true);
      const overdue = Date.now() - started > MEMORY_WAIT_MS;
      const ahead = liveWaiters().find((waiter) => waiter.started < started || (waiter.started === started && waiter.runId < runId));
      if (admitsRun({ held: reserved, total, bytes: reservation.bytes, running: live.length, ahead: ahead?.bytes, overdue })) {
        if (overdue && live.length && reserved + reservation.bytes > total) {
          granted = Math.min(limit, Math.max(total - reserved, 1024 ** 3));
          say(`[remote] no room after ${Math.round(MEMORY_WAIT_MS / 60_000)} min (${gb(reserved)} of ${gb(total)} GB held or reserved); starting with a ${gb(granted)} GB limit\n`);
        }
        writeAtomically(path.join(reservations(), `${runId}.json`), JSON.stringify({ ...reservation, bytes: Math.min(reservation.bytes, granted), asked: granted }));
        return true;
      }
      if (!fs.existsSync(waiting)) writeAtomically(waiting, JSON.stringify({ pid: process.pid, bytes: reservation.bytes, started }));
      const detail = `need ${gb(reservation.bytes)} GB; ${gb(reserved)} of ${gb(total)} GB held or reserved by ${live.length} run(s)`;
      if (detail !== told) {
        told = detail;
        send({ t: "phase", phase: "waiting", detail });
      }
      return false;
    });
    if (admitted) return { waitedMs: Date.now() - started, limit: granted };
    await sleep(1000);
  }
  } finally {
    fs.rmSync(waiting, { force: true });
  }
}

const PAGE = (() => {
  const out = spawnSync("getconf", ["PAGESIZE"], { encoding: "utf8" });
  const parsed = out.status === 0 ? Number(out.stdout.trim()) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 4096;
})();

/** `cpu`: clock ticks the process and its reaped children used. */
interface ProcessInfo { readonly ppid: number; readonly pgrp: number; readonly sid: number; readonly rss: number; readonly cpu: number }

/** Every process by pid. */
function processes(): Map<number, ProcessInfo> {
  const out = new Map<number, ProcessInfo>();
  let names: string[];
  try { names = fs.readdirSync("/proc"); } catch { return out; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const cpu = Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14]);
      out.set(Number(name), { ppid: Number(fields[1]), pgrp: Number(fields[2]), sid: Number(fields[3]), rss: Number(fields[21]) * PAGE, cpu });
    } catch { /* exited */ }
  }
  return out;
}

/** TCP ports in LISTEN state owned by processes of the group. */
function listeningPorts(pids: readonly number[]): Set<number> {
  const inodes = new Map<string, number>();
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let table: string;
    try { table = fs.readFileSync(file, "utf8"); } catch { continue; }
    for (const line of table.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols[3] !== "0A") continue;
      inodes.set(cols[9]!, parseInt(cols[1]!.split(":")[1]!, 16));
    }
  }
  const ports = new Set<number>();
  for (const pid of pids) {
    let fds: string[];
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      try {
        const inode = fs.readlinkSync(`/proc/${pid}/fd/${fd}`).match(/^socket:\[(\d+)\]$/)?.[1];
        if (inode && inodes.has(inode)) ports.add(inodes.get(inode)!);
      } catch { /* closed */ }
    }
  }
  return ports;
}

function readProcRss(pid: number): number {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return Number(fields[21]) * PAGE || 0;
  } catch { return 0; }
}

function cgroupSample(cgDir: string): { pids: number[]; rss: number } | null {
  let raw: string;
  try { raw = fs.readFileSync(path.join(cgDir, "cgroup.procs"), "utf8"); } catch { return null; }
  const pids = raw.trim().split("\n").map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 0);
  let rss = 0;
  for (const pid of pids) rss += readProcRss(pid);
  return { pids, rss };
}

/** $1: accounting file prefix; the rest: the command. Exits with the command's code. */
const SCOPE_WRAPPER = 'record="$1"; shift; cg_rel=$(awk -F: \'$1 == "0" { print $3; exit }\' /proc/self/cgroup 2>/dev/null); [ -n "$cg_rel" ] || cg_rel=$(cut -d: -f3 /proc/self/cgroup | head -n1); cg="/sys/fs/cgroup$cg_rel"; printf "%s\\n" "$cg" > "$record.cg" 2>/dev/null; '
  + '"$@"; code=$?; '
  + 'cat "$cg/memory.peak" > "$record.peak" 2>/dev/null; cat "$cg/memory.swap.peak" > "$record.swap" 2>/dev/null; cat "$cg/memory.events" > "$record.events" 2>/dev/null; exit $code';

/**
 * `peak`: the most the run wanted, what it held in RAM at most and what it had swapped (compressed) at most, which may
 * count a little twice; `swapped` that second part alone. `maxHits`: times the cgroup's use reached its own limit and
 * was pressed back under it, into swap when there is swap. `limitHits`: times that failed and the cgroup's own limit
 * killed; kills beyond those came from the slice above it filling.
 */
interface ScopeMemory { readonly peak: number; readonly swapped: number; readonly oomKills: number; readonly limitHits: number; readonly maxHits: number }

/** Each count at the most any of `seen` read. */
const mostOf = (...seen: readonly ScopeMemory[]): ScopeMemory => ({
  peak: Math.max(...seen.map((m) => m.peak)), swapped: Math.max(...seen.map((m) => m.swapped)), oomKills: Math.max(...seen.map((m) => m.oomKills)),
  limitHits: Math.max(...seen.map((m) => m.limitHits)), maxHits: Math.max(...seen.map((m) => m.maxHits)),
});

const readText = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };

/** Pure. A cgroup's memory.peak, memory.events and memory.swap.peak as numbers (ScopeMemory). */
export function scopeMemory(peak: string, events: string, swapPeak = ""): ScopeMemory {
  const swapped = Number(swapPeak.trim()) || 0;
  return { peak: (Number(peak.trim()) || 0) + swapped, swapped, oomKills: Number(events.match(/^oom_kill (\d+)/m)?.[1] ?? 0), limitHits: Number(events.match(/^oom (\d+)/m)?.[1] ?? 0), maxHits: Number(events.match(/^max (\d+)/m)?.[1] ?? 0) };
}

const readScopeMemory = (dir: string) => scopeMemory(readText(path.join(dir, "memory.peak")), readText(path.join(dir, "memory.events")), readText(path.join(dir, "memory.swap.peak")));

function readAccounting(prefix: string): ScopeMemory {
  const measured = scopeMemory(readText(`${prefix}.peak`), readText(`${prefix}.events`), readText(`${prefix}.swap`));
  fs.rmSync(`${prefix}.peak`, { force: true });
  fs.rmSync(`${prefix}.swap`, { force: true });
  fs.rmSync(`${prefix}.events`, { force: true });
  fs.rmSync(`${prefix}.cg`, { force: true });
  return measured;
}

/** Where systemd records the users whose manager outlives their sessions. */
const LINGER_DIR = process.env.VS_LINGER_DIR ?? "/var/lib/systemd/linger";

/**
 * Why this box can run nothing now, or null. A boat sandbox that was stopped keeps answering ssh for
 * minutes, over an open connection and a new one, while its user manager no longer answers, so no scope
 * can start, and whatever is written there is lost at the next resume. Seen as: boat, asked from inside
 * the sandbox, says it is not running; later the user lingers, so its manager is up from boot to
 * shutdown, yet neither the manager's socket nor its bus is there. A box over ssh is never taken for one:
 * a VM whose user lingers without a bus runs unscoped.
 */
/** The last `boat info self --json` this process got, and when: asked again only after SELF_INFO_MS. */
let selfInfo: { readonly at: number; readonly stdout: string } | null = null;
const SELF_INFO_MS = 5000;
const freshSelfInfo = () => (selfInfo && Date.now() - selfInfo.at < SELF_INFO_MS ? selfInfo.stdout : null);

function shuttingDown(): string | null {
  if (!process.env.BOAT_ID) return null;
  let stdout = freshSelfInfo();
  if (stdout === null) {
    const asked = spawnSync("boat", ["info", "self", "--json"], { encoding: "utf8", timeout: 10_000, env: { ...process.env, PATH, BOAT_NO_UPDATE: "1" } });
    stdout = asked.status === 0 ? asked.stdout : "";
    if (stdout) selfInfo = { at: Date.now(), stdout };
  }
  let state = "";
  try { state = String((JSON.parse(stdout) as { sandbox?: { state?: unknown } }).sandbox?.state ?? ""); } catch { /* boat could not say: believe the box */ }
  if (state && !BOAT_ON.test(state)) return `the box is shutting down: boat reports it ${state}`;
  const user = os.userInfo();
  if (!fs.existsSync(path.join(LINGER_DIR, user.username))) return null;
  const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${user.uid}`;
  return fs.existsSync(path.join(runtime, "systemd", "private")) || fs.existsSync(path.join(runtime, "bus")) ? null : "the box is shutting down: its user services are gone";
}

/**
 * The slice every run's scope sits in: `vs.slice`, for the agent of the box's user. An agent with a home of its own (a
 * test's) gets a slice of its own within it, so what it sets on its slice never reaches the runs of the real one.
 */
const SLICE = HOME === os.userInfo().homedir ? "vs.slice" : `vs-t${createHash("sha256").update(HOME).digest("hex").slice(0, 10)}.slice`;
const SLICE_PATH = SLICE === "vs.slice" ? [SLICE] : ["vs.slice", SLICE];

/** Pure. The sandbox a stay-on command renews by name (`boat extend <id>`), if it names one. */
export function sandboxOf(stayOn: StayOn): string | undefined {
  const [command, verb, sandbox] = stayOn.argv;
  if (command && path.basename(command) === "boat" && verb === "extend" && sandbox && sandbox !== "self" && /^\w[\w-]*$/.test(sandbox)) return sandbox;
}
/** Processes the kernel has killed for memory in the slice every run's scope sits in; 0 where there is no slice. */
const sliceOomKills = () => {
  const user = os.userInfo();
  const file = path.join("/sys/fs/cgroup/user.slice", `user-${user.uid}.slice`, `user@${user.uid}.service`, ...SLICE_PATH, "memory.events");
  return Number(readText(file).match(/^oom_kill (\d+)/m)?.[1] ?? 0);
};
/** Most a single run may use, and all runs together: the rest stays for sshd and the agent. */
const ceiling = () => Math.floor(capacity() * BOX_SHARE);
let scopes: boolean | null = null;

/**
 * User scopes outlive a dropped ssh session only when the user's systemd
 * manager lingers. Every scope goes in one slice capped below RAM, so runs
 * whose limits add up past it OOM-kill runs, never sshd or the agent.
 */
/** How long a lingering user's failed scope probe stands before a run probes again. */
const SCOPE_RETRY_MS = 10 * 60_000;

function canScope(): boolean {
  if (scopes !== null) return scopes;
  const boot = bootId();
  const limit = ceiling();
  const cacheFile = boot ? path.join(ROOT, `scoped-${boot}-${limit}`) : "";
  if (cacheFile) {
    try {
      const cached = fs.readFileSync(cacheFile, "utf8").trim();
      if (cached === "1" || cached === "0") return (scopes = cached === "1");
      if (Date.now() - Number(/^0:(\d+)$/.exec(cached)?.[1] ?? 0) < SCOPE_RETRY_MS) return (scopes = false);
    } catch { /* probe below */ }
  }
  const lingers = fs.existsSync(path.join(LINGER_DIR, os.userInfo().username));
  scopes = lingers && spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--collect", "-p", "MemoryMax=64M", "--", "true"], { stdio: "ignore", timeout: 10_000 }).status === 0;
  // A lingering user whose scope failed may be on a box that is shutting down, or whose manager is not up yet: probe again in a while.
  if (cacheFile) {
    try {
      fs.mkdirSync(ROOT, { recursive: true });
      for (const name of fs.readdirSync(ROOT)) {
        if (name.startsWith("scoped-") && path.join(ROOT, name) !== cacheFile) fs.rmSync(path.join(ROOT, name), { force: true });
      }
      fs.writeFileSync(cacheFile, scopes ? "1\n" : lingers ? `0:${Date.now()}\n` : "0\n");
    } catch { /* optional cache */ }
  }
  return scopes;
}

const appendRunsLog = (file: string, entry: unknown) => appendJsonlRotated(file, entry, path.join(path.dirname(file), "runs-log.lock"));

const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const AGENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const ORPHAN_RUN_AGE_MS = 60 * 60 * 1000;
async function runBoxMaintenance(bare: string, currentRunId: string) {
  const now = Date.now();
  try {
    const gcStamp = path.join(bare, ".vs-last-gc");
    const gcStat = fs.statSync(gcStamp, { throwIfNoEntry: false });
    const refStat = gcStat ?? fs.statSync(path.join(bare, "config"), { throwIfNoEntry: false });
    if (refStat && now - refStat.mtimeMs > MAINTENANCE_INTERVAL_MS) {
      fs.writeFileSync(gcStamp, `${now}\n`);
      spawn("git", ["gc", "--prune=7.days.ago", "--quiet"], { cwd: bare, detached: true, stdio: "ignore" }).unref();
    } else if (!gcStat) {
      fs.writeFileSync(gcStamp, `${now}\n`);
    }
  } catch { /* best-effort gc */ }
  try {
    const agentStamp = path.join(ROOT, ".last-agent-prune");
    const agentStat = fs.statSync(agentStamp, { throwIfNoEntry: false });
    if (agentStat && now - agentStat.mtimeMs <= MAINTENANCE_INTERVAL_MS) return;
    fs.writeFileSync(agentStamp, `${now}\n`);
    const agentsDir = path.join(ROOT, "agent");
    if (fs.existsSync(agentsDir)) {
      const currentAgent = path.basename(import.meta.dirname);
      for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
        if (entry.name === currentAgent) continue;
        const full = path.join(agentsDir, entry.name);
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (stat && now - stat.mtimeMs > AGENT_RETENTION_MS) fs.rmSync(full, { recursive: true, force: true });
      }
    }
    const rDir = runsDir();
    const liveRuns = new Set<string>([currentRunId]);
    if (fs.existsSync(rDir)) {
      const entries = fs.readdirSync(rDir);
      for (const name of entries) {
        if (!name.endsWith(".sock")) continue;
        const id = name.slice(0, -5);
        if (id === currentRunId) continue;
        const full = path.join(rDir, name);
        const probe = await connectTo(full);
        if (probe) {
          probe.destroy();
          liveRuns.add(id);
        } else {
          const stat = fs.lstatSync(full, { throwIfNoEntry: false });
          if (stat && now - stat.mtimeMs > ORPHAN_RUN_AGE_MS) fs.rmSync(full, { force: true });
        }
      }
      for (const name of entries) {
        if (!name.endsWith(".log")) continue;
        const id = name.slice(0, -4);
        if (liveRuns.has(id)) continue;
        const full = path.join(rDir, name);
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (stat && now - stat.mtimeMs > ORPHAN_RUN_AGE_MS) fs.rmSync(full, { force: true });
      }
    }
    const statesDir = path.join(ROOT, "state");
    if (fs.existsSync(statesDir)) {
      for (const wtEntry of fs.readdirSync(statesDir, { withFileTypes: true })) {
        if (!wtEntry.isDirectory()) continue;
        const wtState = path.join(statesDir, wtEntry.name);
        for (const name of fs.readdirSync(wtState)) {
          const match = name.match(/^run-(.+)\.(?:peak|swap|events|cg)$/);
          if (!match || liveRuns.has(match[1]!)) continue;
          const full = path.join(wtState, name);
          const stat = fs.lstatSync(full, { throwIfNoEntry: false });
          if (stat && now - stat.mtimeMs > ORPHAN_RUN_AGE_MS) fs.rmSync(full, { force: true });
        }
      }
    }
  } catch { /* best-effort maintenance */ }
}

let supportsLiteralScopeArgs: boolean | undefined;

/**
 * Each scope starts with swap disabled. Allow zswap only once its cgroup confirms that writeback is disabled.
 */
const SWAP_PRELUDE = 'cg="/sys/fs/cgroup$(awk -F: \'$1 == "0" { print $3; exit }\' /proc/self/cgroup 2>/dev/null)"; '
  + '{ [ "$(cat /sys/module/zswap/parameters/enabled)" = Y ] && echo 0 > "$cg/memory.zswap.writeback" && [ "$(cat "$cg/memory.zswap.writeback")" = 0 ] '
  + '&& systemctl --user set-property --runtime "${cg##*/}" MemorySwapMax=infinity; } >/dev/null 2>&1; exec "$@"';

/** What bootstrap.sh (memory_overflow) sets so a run past its limit is compressed rather than killed. */
const ZSWAP_CONF = "/etc/tmpfiles.d/vibestack-zswap.conf";

/**
 * Turns zswap on again where bootstrap set it up and the box came up without it. Boat boxes resumed from a stop came up
 * with zswap off though systemd-tmpfiles-setup had run, and their runs past a limit were killed rather than compressed.
 */
function keepZswap() {
  if (readTrimmed("/sys/module/zswap/parameters/enabled") === "Y" || !fs.existsSync(ZSWAP_CONF)) return;
  spawnSync("sudo", ["-n", "systemd-tmpfiles", "--create", ZSWAP_CONF], { stdio: "ignore", timeout: 10_000 });
}

/** OOMPolicy=continue keeps systemd from SIGTERMing the rest of the scope when the kernel kills a process. */
function inScope(limit: number, argv: readonly string[], unit?: string): string[] {
  keepZswap();
  // The slice's share of the box, and swap for each scope to allow itself (SWAP_PRELUDE), set before every scope so
  // an agent of an earlier version on this box, which forbade swap, cannot leave it so.
  spawnSync("systemctl", ["--user", "set-property", "--runtime", SLICE, `MemoryMax=${ceiling()}`, "MemorySwapMax=infinity"], { stdio: "ignore", timeout: 10_000 });
  supportsLiteralScopeArgs ??= spawnSync("systemd-run", ["--help"], { encoding: "utf8", timeout: 10_000 }).stdout?.includes("--expand-environment=") ?? false;
  return [
    "systemd-run", "--user", "--scope", "--quiet", "--collect", `--slice=${SLICE}`,
    ...(supportsLiteralScopeArgs ? ["--expand-environment=no"] : []),
    ...(unit ? [`--unit=${unit}`, "-p", "TimeoutStopSec=3s"] : []),
    "-p", `MemoryMax=${limit}`, "-p", "MemorySwapMax=0", "-p", "OOMPolicy=continue", "--", "/bin/sh", "-c", SWAP_PRELUDE, "vs-swap", ...argv,
  ];
}

/** Keeps `current` and the newest refs under a prefix, `keep` in all: ref names lead with their run's time, and snapshot commits all share one date. */
async function pruneRefs(bare: string, prefix: string, keep: number, current: string) {
  const refs = (await git(bare, ["for-each-ref", "--sort=-refname", "--format=%(refname)", prefix])).toString().split("\n").filter((ref) => ref && ref !== current);
  const obsolete = refs.slice(keep - 1);
  if (!obsolete.length) return;
  await git(bare, ["update-ref", "--stdin"], { input: obsolete.map((ref) => `delete ${ref}\n`).join("") });
}

/**
 * What a run uses of the machine's shared cache. `turbo`: the credentials for
 * every turbo run on the box, not only the ones vibestack's task runner wraps
 * (`turbo run dev` directly), when any turbo.json in the worktree names the
 * same cache; the box token, when the machine has one, so box artifacts stay
 * in the box namespace. `packs`: the shared spec results the client granted.
 * A box token the cache worker turns away (asked once per run) is one line
 * and neither, so nothing fails against it all run long.
 */
async function sharedCache(run: RunRequest, wt: string): Promise<{ turbo: NodeJS.ProcessEnv; packs: PackRemote | null }> {
  const turbo = turboCache(wt, HOME);
  const box = run.packs ?? (turbo?.role === "box" ? turbo : null);
  const off = box !== null && await refused(box);
  if (off) say(`[remote] the shared cache at ${box.apiUrl} does not accept this machine's boxToken: this run uses no remote Turbo cache and shares no spec results (deploy the cache worker with CACHE_BOX_TOKEN set to that token)\n`);
  return { turbo: turbo && !(off && turbo.role === "box") ? { TURBO_API: turbo.apiUrl, TURBO_TOKEN: turbo.token } : {}, packs: off ? null : run.packs };
}

/**
 * Why a command cannot start (missing directory or program), checked before
 * spawning, so a scope wrapper's shell cannot turn it into an ordinary exit.
 */
function cannotStart(program: string, cwd: string, searchPath: string): NodeJS.ErrnoException | null {
  const missing = (message: string) => Object.assign(new Error(message), { code: "ENOENT" });
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return missing(`no directory ${cwd}`);
  const candidates = program.includes("/") ? [path.resolve(cwd, program)] : searchPath.split(":").filter(Boolean).map((dir) => path.join(dir, program));
  const runnable = (file: string) => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  };
  return candidates.some(runnable) ? null : missing(`${program}: command not found`);
}

/**
 * The box's own Chrome for Bombadil (CHROME), when the box ships one: on boat
 * sandboxes Bombadil's navigations time out in Playwright's Chromium and pass
 * in the system Chrome. Playwright's browser tests keep their own Chromium.
 */
function systemChrome(): NodeJS.ProcessEnv {
  if (process.env.CHROME) return {};
  const chrome = ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"].find((file) => fs.existsSync(file));
  return chrome ? { CHROME: chrome } : {};
}

// ------------------------------------------------------------- lazy outputs

const size = (bytes: number) => (bytes >= 1024 ** 3 ? `${gb(bytes)} GB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} kB`);
const bytesOf = (wt: string, files: readonly PathDelta[]) => files.reduce((sum, file) => sum + (fs.lstatSync(path.join(wt, file.path), { throwIfNoEntry: false })?.size ?? 0), 0);

/**
 * Says in one line what a run left on the box (`left`: the lazy outputs that differ from what the laptop holds)
 * and how to get it, when that changed since the worktree's last run said so.
 */
async function sayStayed(needs: Requirements, bare: string, wt: string, stateDir: string, left: readonly PathDelta[]) {
  const stayed = left.filter((file) => file.target !== null);
  const mark = path.join(stateDir, "stayed");
  const now = stayed.length ? (await git(bare, ["hash-object", "--stdin"], { input: stayed.map((file) => `${file.target!.blob} ${file.path}`).join("\n") })).toString().trim() : "";
  if (now === fs.readFileSync(mark, { encoding: "utf8", flag: "a+" })) return;
  fs.writeFileSync(mark, now);
  if (!stayed.length) return;
  const globs = new Set(stayed.map((file) => needs.lazyOutputs.find((glob) => path.matchesGlob(file.path, glob))));
  say(`[remote] ${stayed.length} file${stayed.length === 1 ? "" : "s"} (${size(bytesOf(wt, stayed))}) matching ${[...globs].join(", ")} stayed on the box; \`vsr pull\` brings them all back, \`vsr pull '<glob>'\` the ones it matches\n`);
}

/**
 * `box.ts pull <repoKey> <worktreeKey>`, with `{ globs, needs }` on stdin: commits the lazy outputs the worktree
 * holds now (those matching `globs`, when there are any) on an empty commit and prints the pair for the client to fetch.
 */
async function pull(repoKey: string, key: string) {
  const { globs, needs } = JSON.parse(fs.readFileSync(0, "utf8")) as { globs: readonly string[]; needs: Requirements };
  const bare = path.join(ROOT, "repos", `${repoKey}.git`);
  const stateDir = path.join(ROOT, "state", key);
  const owned = path.join(stateDir, "owned");
  const wt = fs.existsSync(owned) ? fs.readFileSync(owned, "utf8") : "";
  if (!wt || !fs.existsSync(path.join(wt, ".git"))) { process.stdout.write(JSON.stringify({ files: 0 }) + "\n"); return; }
  await withLock(stateDir, async () => {
    const held = await snapshot({ worktree: wt, indexFile: path.join(stateDir, "index") }, { include: [...needs.include, ...needs.outputs, ...needs.lazyOutputs], maxFileBytes: MAX_FILE_BYTES });
    const empty = (await git(bare, ["mktree"], { input: "" })).toString().trim();
    const asked = await overlay(bare, empty, held.commit, (d) => !returnsToLaptop(needs, d.path) && (!globs.length || globs.some((glob) => path.matchesGlob(d.path, glob))));
    if (!asked.taken.length) { process.stdout.write(JSON.stringify({ files: 0 }) + "\n"); return; }
    const commit = async (tree: Sha, parents: readonly Sha[]) => (await git(bare, ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", "vibestack remote pull"], { env: IDENTITY })).toString().trim();
    const base = await commit(empty, []);
    const result = await commit(asked.tree, [base]);
    const ref = `refs/vs/${key}/pull/${Date.now().toString(36)}-${process.pid}`;
    await git(bare, ["update-ref", ref, result]);
    await pruneRefs(bare, `refs/vs/${key}/pull/`, 3, ref);
    process.stdout.write(JSON.stringify({ base, result, ref, files: asked.taken.length, bytes: bytesOf(wt, asked.taken) }) + "\n");
  });
}

const COALESCE_FLUSH_BYTES = 32 * 1024;

function attachStreamCoalescer(session: Session, child: ChildProcess): () => void {
  let closed = false;
  const pendingOut: Record<"out" | "err", { chunks: Buffer[]; bytes: number; timer: NodeJS.Timeout | null }> = {
    out: { chunks: [], bytes: 0, timer: null },
    err: { chunks: [], bytes: 0, timer: null },
  };
  const flushStream = (stream: "out" | "err") => {
    const buf = pendingOut[stream];
    if (buf.timer) { clearTimeout(buf.timer); buf.timer = null; }
    if (closed || !buf.chunks.length) return;
    const merged = buf.chunks.length === 1 ? buf.chunks[0]! : Buffer.concat(buf.chunks);
    buf.chunks = [];
    buf.bytes = 0;
    session.output(stream, merged);
  };
  const enqueueStream = (stream: "out" | "err", chunk: Buffer) => {
    if (closed) return;
    const buf = pendingOut[stream];
    buf.chunks.push(chunk);
    buf.bytes += chunk.length;
    if (buf.bytes >= COALESCE_FLUSH_BYTES) flushStream(stream);
    else if (!buf.timer) buf.timer = setTimeout(() => flushStream(stream), 4);
  };
  const onOut = (chunk: Buffer) => enqueueStream("out", chunk);
  const onErr = (chunk: Buffer) => enqueueStream("err", chunk);
  child.stdout!.on("data", onOut);
  child.stderr!.on("data", onErr);
  return () => {
    child.stdout!.off("data", onOut);
    child.stderr!.off("data", onErr);
    flushStream("out");
    flushStream("err");
    closed = true;
  };
}

// ------------------------------------------------------------- serve

async function serve(session: Session) {
  const run = await session.firstRun();
  if (!run) return;
  if (!NAME.test(run.repoKey) || !NAME.test(run.key)) throw new Error("invalid repository key");
  const { runId } = session;
  const bare = path.join(ROOT, "repos", `${run.repoKey}.git`);
  const stateDir = path.join(ROOT, "state", run.key);
  fs.mkdirSync(stateDir, { recursive: true });
  const began = Date.now();
  let limit = Math.min(run.needs.memoryBytes, ceiling());
  const record = (outcome: Outcome, exitCode: number, extra: Partial<RunRecord> = {}): RunRecord => ({
    runId, box: os.hostname(), worktree: run.worktree, script: run.script, argv: run.argv, outcome, exitCode,
    waitedMs: 0, setupMs: Date.now() - began, durationMs: 0, requestedBytes: run.needs.memoryBytes, limitBytes: limit,
    peakBytes: 0, cgroupPeakBytes: 0, oomKills: 0, boxMemoryBytes: capacity(), endedAt: new Date().toISOString(), ...extra,
  });
  const stop = () => send({ t: "exit", record: record("cancelled", 130) });
  /** True when the box is shutting down: every client was told, and nothing more runs for this job. */
  const down = () => {
    const why = shuttingDown();
    if (why) session.down(why);
    return why !== null;
  };
  if (down()) return;

  // Pushed states: the one this run waits for, and later live edits.
  let awaited: { state: Sha; resolve: () => void } | null = null;
  let live: { state: Sha; ref: string } | null = null;
  let applyLive: () => void = () => undefined;
  session.onPushed = (state, ref) => {
    if (awaited?.state === state) {
      awaited.resolve();
      awaited = null;
      void git(bare, ["update-ref", "-d", ref]).catch(() => undefined);
      return;
    }
    live = { state, ref };
    applyLive();
  };

  if (run.stayOn) await restored({ cli: run.stayOn.argv[0]!, say, stop: session.whenCancelled, known: freshSelfInfo() });
  if (session.cancelled) return stop();
  const created = await ensureRepo(bare);
  // A new repository, or one without the commits the laptop got from origin, gets them from origin before the laptop is asked for anything.
  if (!hasCommit(bare, run.state) && (created || (run.upstream !== null && !hasCommit(bare, run.upstream)))) await fetchOrigin(session, run, bare);
  if (session.cancelled) return stop();
  // Named by a ref, origin's commit is one the laptop knows when it pushes, so only its own commits travel, however far origin has moved on.
  if (run.upstream !== null && hasCommit(bare, run.upstream)) await git(bare, ["update-ref", `refs/vs/${run.key}/upstream`, run.upstream]);
  if (!hasCommit(bare, run.state)) {
    const arrived = new Promise<void>((resolve) => { awaited = { state: run.state, resolve }; });
    session.needsClient = true;
    send({ t: "need", state: run.state, repo: `~/.vibestack/repos/${run.repoKey}.git` });
    await Promise.race([arrived, session.whenCancelled]);
    session.needsClient = false;
    if (session.cancelled) return stop();
    if (!hasCommit(bare, run.state)) throw new Error("the client did not push the worktree state");
  }
  const wt = worktreeDir(run, stateDir);
  let current = run.state;
  const starting: Replacing = { key: run.key, cwd: run.cwd, script: run.script, argv: run.argv, tree: run.tree, kind: run.needs.lifetime.kind };
  const startedAgo = (older: { readonly startedAt: number }) => `started ${minutes(Date.now() - older.startedAt)}m ago`;
  /** Moves the worktree to a laptop state and records it, as one step under the worktree's lock; the checks that ran on other files are told. */
  const moveTo = (state: Sha) => withLock(stateDir, async () => {
    await materialize(run, bare, wt, state);
    moveWorktree(run.key, { state, tree: (await git(bare, ["rev-parse", `${state}^{tree}`])).toString().trim(), delivered: run.delivered }, runId);
  });
  await moveTo(current);
  send({ t: "synced", state: current });
  // Setup and the command run the user's code: only for a client that has heard this run.
  await Promise.race([session.confirmed, session.whenCancelled]);
  if (session.cancelled) return stop();
  const replaced = superseded(runId, starting).filter((older) => stopJob(older.runId, "superseded"));
  for (const older of replaced) say(`[remote] replaced run ${older.runId} (${startedAgo(older)})\n`);
  for (const deadline = Date.now() + REPLACE_WAIT_MS; Date.now() < deadline && !session.cancelled && replaced.some((older) => isLive(older.runId, readJob(older.runId)));) await sleep(200);
  if (session.cancelled) return stop();
  if (down()) return;

  if (run.needs.memoryBytes > limit) say(`[remote] ${run.script ?? run.argv[0]} asks for ${gb(run.needs.memoryBytes)} GB but this box has ${gb(capacity())} GB; running with a ${gb(limit)} GB limit\n`);
  const depot = openDepot(run.home, wt);
  const turboLinked = linkTurboCache(wt, depotPaths(depot, run.repoKey).turbo);
  const [shared, nodeBin] = await Promise.all([sharedCache(run, wt), ensureNode(run.needs.node)]);
  if (session.cancelled) return stop();
  const tools = depotEnv({ depot, repoKey: run.repoKey, nodeBin, path: PATH, turboLinked });
  const compileCache = process.env.NODE_COMPILE_CACHE || path.join(ROOT, "node-compile-cache");
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_COMPILE_CACHE: compileCache, ...tools, ...shared.turbo, ...systemChrome(), ...run.env, PATH: tools.PATH, VIBESTACK_REMOTE_SIDE: "1", VIBESTACK_REMOTE_RUN: runId };
  const initial = await pullPool({ depot, repoKey: run.repoKey, node: run.needs.node, packs: shared.packs }, session.whenCancelled);
  if (session.cancelled) return stop();
  const seeded = seedPool(depotPaths(depot, run.repoKey).pool, wt, depot.store);
  // No terminal here: installers must not stop to ask (pnpm's "remove node_modules?").
  const setupEnv = { ...env, CI: env.CI ?? "true" };
  // Setup serves every command, so it gets the largest command's limit (an install's builds outgrow a small command's);
  // older clients send no such field.
  const setupLimit = Math.max(limit, Math.min(ceiling(), run.needs.setupMemoryBytes ?? limit));
  const killedBefore = sliceOomKills();
  const unprepared = await prepare({
    run, worktree: wt, stateDir, depot, boot: bootId(), say, stopped: () => session.cancelled, whenStopped: session.whenCancelled,
    restored: run.stayOn ? () => restored({ cli: run.stayOn!.argv[0]!, say, stop: session.whenCancelled }) : undefined,
    shell: (command) => runShell(session, command, wt, setupEnv, setupLimit),
    phase: (phase, detail) => send({ t: "phase", phase, detail }),
  });
  if (session.cancelled) return stop();
  if (unprepared) {
    if (down()) return;
    const outOfMemory = sliceOomKills() > killedBefore;
    const crowded = heldBy(liveReservations().filter((r) => r.runId !== runId), false) + setupLimit > ceiling();
    say(outOfMemory
      ? crowded
        ? `[remote] ${unprepared.phase} ran out of memory (exit ${unprepared.code}) while other runs held the rest of this box's ${gb(ceiling())} GB; run it again once fewer run, or raise remote.memoryGb in vibestack.json so it waits until its ${gb(setupLimit)} GB is free\n`
        : `[remote] ${unprepared.phase} ran out of memory at its ${gb(setupLimit)} GB limit (exit ${unprepared.code}); raise remote.memoryGb, or the memoryGb of the project's largest command, in vibestack.json\n`
      : `[remote] ${unprepared.phase} failed with exit ${unprepared.code}: \`${unprepared.command}\` (remote.${unprepared.phase}); its output is above\n`);
    send({ t: "exit", record: record("failed", unprepared.code) });
    return;
  }
  const setupMs = Date.now() - began;

  const wanted = Math.min(limit, run.needs.watch ? WATCH_RESERVATION : run.needs.reserveBytes);
  const admission = await admit(session, runId, { pid: process.pid, boot: bootId(), bytes: wanted, worktree: run.worktree, argv: run.argv, started: Date.now() }, limit);
  const { waitedMs } = admission;
  const reserve = Math.min(wanted, admission.limit);
  limit = Math.floor(spareLimit(admission.limit, ceiling(), heldBy(liveReservations().filter((r) => r.runId !== runId), true)));
  const reservationFile = path.join(reservations(), `${runId}.json`);
  if (session.cancelled) { fs.rmSync(reservationFile, { force: true }); return stop(); }

  if (down()) { fs.rmSync(reservationFile, { force: true }); return; }
  const scopeUnit = canScope() ? `vs-${runId}.scope` : null;
  const scoped = scopeUnit !== null;
  // In a scope, a small wrapper outlives the command so it can read the scope's
  // exact peak and OOM count before the scope disappears.
  const accounting = path.join(stateDir, `run-${runId}`);
  const argv = scopeUnit ? inScope(limit, ["/bin/sh", "-c", SCOPE_WRAPPER, "vs-run", accounting, ...run.argv], scopeUnit) : [...run.argv];
  const startedRun = Date.now();
  if (run.cwd !== "" && !safePath(run.cwd)) throw new Error(`invalid working directory ${JSON.stringify(run.cwd)}`);
  const runCwd = path.resolve(wt, run.cwd);
  const resolvedWt = path.resolve(wt);
  if (runCwd !== resolvedWt && !runCwd.startsWith(resolvedWt + path.sep)) throw new Error(`working directory escapes worktree: ${JSON.stringify(run.cwd)}`);
  const missing = cannotStart(run.argv[0]!, runCwd, env.PATH ?? "");
  const child = missing ? null : session.spawnTracked(argv[0]!, argv.slice(1), { cwd: runCwd, env, stdin: true });
  const spawnError = missing ?? (child && await new Promise<NodeJS.ErrnoException | null>((resolve) => { child.once("spawn", () => resolve(null)); child.once("error", resolve); }));
  if (!child || spawnError || !child.pid) {
    fs.rmSync(reservationFile, { force: true });
    say(`[remote] cannot run ${run.argv[0]} in ${run.cwd || "."}: ${spawnError?.message ?? "no process"}\n`);
    const failed = record("failed", spawnError?.code === "ENOENT" ? 127 : 126, { waitedMs, setupMs });
    await appendRunsLog(path.join(ROOT, "runs.jsonl"), { ...failed, scoped });
    send({ t: "exit", record: failed });
    return;
  }
  const pgid = child.pid;
  session.running();
  writeAtomically(reservationFile, JSON.stringify({ pid: process.pid, group: pgid, boot: bootId(), bytes: reserve, asked: admission.limit, worktree: run.worktree, argv: run.argv, started: startedRun } satisfies Reservation));
  for (const name of session.pendingSignals.splice(0)) killGroup(pgid, name);
  const closeStreams = attachStreamCoalescer(session, child);

  let syncing = Promise.resolve();
  applyLive = () => {
    syncing = syncing.then(async () => {
      const next = live;
      if (!next || next.state === current || !hasCommit(bare, next.state)) return;
      await moveTo(next.state);
      current = next.state;
      await git(bare, ["update-ref", "-d", next.ref]).catch(() => undefined);
      send({ t: "synced", state: current });
    }).catch((error: unknown) => say(`[remote] live sync failed: ${(error as Error).message}\n`));
  };
  applyLive();

  let peak = 0;
  let open = new Set<number>();
  let cachedCgDir = "";
  // What the scope's own counters said last: a run that is cancelled takes the wrapper that would report them with it.
  let polled: ScopeMemory = { peak: 0, swapped: 0, oomKills: 0, limitHits: 0, maxHits: 0 };
  let crowded = false;
  let swapNoted = false;
  const sharesSlice = () => liveReservations().some((r) => r.runId !== runId && r.group !== undefined) || othersInSlice(cachedCgDir);
  // Swap the box's own pressure took is not this run outgrowing its limit: only its own limit pressing it back is.
  const noteSwap = (m: ScopeMemory) => {
    if (swapNoted || m.swapped === 0 || m.maxHits === 0) return;
    swapNoted = true;
    say(`[remote] ${run.script ?? run.argv[0]} outgrew its ${gb(limit)} GB limit: what it holds past it is compressed in RAM, so it runs slower\n`);
  };
  const watchPorts = run.needs.watch;
  const pollMs = watchPorts || !scoped ? 1000 : 3000;
  const monitor = setInterval(() => {
    if (scoped && !cachedCgDir) cachedCgDir = readTrimmed(`${accounting}.cg`);
    const sampled = cachedCgDir ? cgroupSample(cachedCgDir) : null;
    const group = sampled ? null : [...members(pgid)];
    const rss = sampled ? sampled.rss : group!.reduce((sum, [, p]) => sum + p.rss, 0);
    peak = Math.max(peak, rss);
    if (cachedCgDir) {
      const raised = readNumber(path.join(cachedCgDir, "memory.max"));
      if (raised !== null && raised > limit) limit = raised;
      const now = readScopeMemory(cachedCgDir);
      if (now.oomKills > polled.oomKills) {
        // The slice filling is others' doing only while other runs share it; alone, this run filled it.
        const cause = now.limitHits > polled.limitHits || !sharesSlice() ? "limit" : "slice";
        if (cause === "slice") crowded = true;
        say(`[remote] ${oomNote(run, cause, limit)} (${now.oomKills} killed so far); what is left of it goes on\n`);
      }
      noteSwap(now);
      polled = mostOf(polled, now);
    }
    if (watchPorts || Date.now() - startedRun > 3000) {
      const pids = sampled ? sampled.pids : group!.map(([pid]) => pid);
      const ports = listeningPorts(pids);
      for (const port of ports) if (!open.has(port)) send({ t: "port", port, open: true });
      for (const port of open) if (!ports.has(port)) send({ t: "port", port, open: false });
      open = ports;
      session.listening = ports.size > 0;
    }
  }, pollMs);

  let settled: () => void = () => undefined;
  const warming = around({ depot, repoKey: run.repoKey, worktree: wt, node: run.needs.node, packs: shared.packs, seeded, initial, say }, { exited: new Promise<void>((resolve) => { settled = resolve; }) });
  // The command is done when it exits; a background child it left holding
  // stdout gets two seconds, then the rest of the group is stopped.
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    child.on("exit", (c, s) => {
      const settle = setTimeout(() => { killGroup(pgid, "SIGTERM"); resolve([c, s]); }, 2000);
      child.on("close", () => { clearTimeout(settle); resolve([c, s]); });
    });
  });
  closeStreams();
  clearInterval(monitor);
  const cgDir = cachedCgDir || (scoped ? readTrimmed(`${accounting}.cg`) : "");
  const atExit = cgDir ? readScopeMemory(cgDir) : polled;
  const written = readAccounting(accounting);
  const measured = mostOf(written, polled, atExit);
  if (measured.oomKills > polled.oomKills && measured.limitHits === 0 && sharesSlice()) crowded = true;
  noteSwap(measured);
  if (scopeUnit) {
    const failure = await new Promise<Error | null>((resolve) => {
      execFile("systemctl", ["--user", "stop", scopeUnit], { timeout: 10_000 }, (error) => resolve(error));
    });
    if (failure && cgDir && /^populated 1$/m.test(readText(path.join(cgDir, "cgroup.events")))) say(`[remote] could not stop ${scopeUnit}: ${failure.message.trim()}\n`);
  }
  // Whatever of the session ignored SIGTERM goes now, before its memory is released.
  for (let tries = 0; tries < 30 && members(pgid).size; tries++) await sleep(100);
  if (members(pgid).size) killGroup(pgid, "SIGKILL");
  fs.rmSync(reservationFile, { force: true });
  await raiseLimits().catch(() => undefined);
  settled();
  await syncing;
  const warm = await warming.report;
  const exitCode = code ?? 128 + (signal ? os.constants.signals[signal] : 0);
  // A box that went down between the last look and the spawn fails the scope at once: nothing ran, and the client wakes the box.
  if (scoped && exitCode !== 0 && !session.cancelled && Date.now() - startedRun < SCOPE_FAILS_MS && down()) return;
  const outcome: Outcome = session.cancelled ? "cancelled" : measured.oomKills > 0 || (!scoped && exitCode === 137 && peak >= limit * 0.85) ? "oom" : "exited";

  // Outputs: what the box worktree now holds beyond the laptop state it was last moved to. That state is the
  // worktree's, not this job's: another command may have moved the worktree since this one started, and a
  // result against this job's own state would report that move as this command's output.
  await withLock(stateDir, async () => {
    const result = await snapshot({ worktree: wt, indexFile: path.join(stateDir, "index") }, { include: [...run.needs.include, ...run.needs.outputs, ...run.needs.lazyOutputs], maxFileBytes: MAX_FILE_BYTES });
    const at = worktreeAt(run.key) ?? { state: current, delivered: run.delivered };
    // The laptop holds that state plus the outputs it last applied, which it never sends back. One predicate,
    // returnsToLaptop, decides both what that base holds and what the result brings: a lazy output is in neither.
    const delivered = at.delivered && hasCommit(bare, at.delivered) ? at.delivered : at.state;
    const laptop = await withAdded(bare, at.state, delivered, (file) => isOutput(run.needs, file) && returnsToLaptop(run.needs, file));
    const back = await overlay(bare, laptop.commit, result.commit, (d) => returnsToLaptop(run.needs, d.path));
    await sayStayed(run.needs, bare, wt, stateDir, back.left);
    if (!back.taken.length) return;
    // A child of its base, so a client that fetches the result has the base to check and to apply from.
    const commit = (await git(bare, ["commit-tree", back.tree, "-p", laptop.commit, "-m", "vibestack remote outputs"], { env: IDENTITY })).toString().trim();
    const outRef = `refs/vs/${run.key}/out/${runId}`;
    await git(bare, ["update-ref", outRef, commit]);
    await pruneRefs(bare, `refs/vs/${run.key}/out/`, 20, outRef);
    // The box now assumes the laptop takes these outputs; a later revert there is real news.
    await git(bare, ["update-ref", `refs/vs/${run.key}/in`, commit]);
    send({ t: "result", base: laptop.commit, result: commit, ref: outRef });
  });

  const final = record(outcome, outcome === "cancelled" ? 130 : exitCode, {
    waitedMs, setupMs, durationMs: Date.now() - startedRun, peakBytes: peak, cgroupPeakBytes: measured.peak, oomKills: measured.oomKills,
    ...(measured.swapped > 0 ? { swapPeakBytes: measured.swapped } : {}),
    ...(measured.oomKills > 0 && scoped ? { oomCause: crowded && measured.limitHits === 0 ? "slice" as const : "limit" as const } : {}), warm,
    facts: boxFacts({ stateDir, depot, repoKey: run.repoKey, node: run.needs.node }),
  });
  await appendRunsLog(path.join(ROOT, "runs.jsonl"), { ...final, scoped });
  await runBoxMaintenance(bare, runId);
  send({ t: "exit", record: final });
  const alone = () => fs.readdirSync(runsDir()).every((name) => name === runId || !isLive(name, readJob(name)));
  lingering = Promise.allSettled([warming.shared, upkeep({ depot, repoKey: run.repoKey, home: HOME, state: ROOT, alone, env })]);
}

/** `box.ts status`: one JSON object about the box, for `vibestack remote status`. */
function status() {
  const table = processes();
  const runs = liveReservations().map((r) => ({
    worktree: r.worktree, argv: r.argv, reservedBytes: r.bytes, startedAt: r.started,
    rssBytes: r.group ? [...members(r.group, table).values()].reduce((sum, p) => sum + p.rss, 0) : 0,
  }));
  const available = Number(fs.readFileSync("/proc/meminfo", "utf8").match(/MemAvailable:\s+(\d+)/)?.[1] ?? 0) * 1024;
  let diskFree = 0;
  try { const s = fs.statfsSync(HOME); diskFree = s.bavail * s.bsize; } catch { /* unknown */ }
  process.stdout.write(JSON.stringify({
    hostname: os.hostname(), arch: os.arch(), cpus: os.cpus().length, load: os.loadavg(),
    capacityBytes: capacity(), availableBytes: available, diskFreeBytes: diskFree, runs,
  }) + "\n");
}

const socketOf = (runId: string) => path.join(runsDir(), `${runId}.sock`);
const logOf = (runId: string) => path.join(runsDir(), `${runId}.log`);

const connectTo = (file: string) => new Promise<net.Socket | null>((resolve) => {
  const socket = net.connect(file);
  socket.once("connect", () => { socket.removeAllListeners("error"); resolve(socket); });
  socket.once("error", () => resolve(null));
});

/** Listens on the run's socket; false when a live owner already holds it. */
async function listen(server: net.Server, file: string): Promise<boolean> {
  for (let tries = 0; tries < 2; tries++) {
    const error = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      server.once("error", resolve);
      server.listen(file, () => { server.off("error", resolve); resolve(null); });
    });
    if (!error) return true;
    if (error.code !== "EADDRINUSE") throw error;
    const probe = await connectTo(file);
    if (probe) { probe.destroy(); return false; }
    fs.rmSync(file, { force: true });
  }
  return false;
}

/** `box.ts own <runId>`: owns one job from start to release, detached from every ssh link and client. */
async function own(runId: string) {
  fs.mkdirSync(runsDir(), { recursive: true, mode: 0o700 });
  let session: Session | null = null;
  const server = net.createServer({ allowHalfOpen: true }, (socket) => { if (session) session.attach(socket); else socket.destroy(); });
  if (!await listen(server, socketOf(runId))) { flushCompileCache(); process.exit(0); }
  const job = new Session(runId);
  session = active = job;
  let crashing = false;
  process.on("uncaughtException", (error) => {
    if (crashing) return;
    crashing = true;
    job.cancel();
    send({ t: "fatal", message: error.message });
    job.finished();
    void Promise.race([job.released, sleep(5000)]).then(async () => {
      server.close();
      await job.close();
      active = null;
      try { job.journal.close(); } catch { /* already closed */ }
      fs.rmSync(socketOf(runId), { force: true });
      process.exit(1);
    });
  });
  process.on("SIGUSR2", () => {
    const why = stopWhy(runId);
    if (why === "moved") job.moved();
    else job.stop(why);
  });
  sweepJobs();
  try {
    await serve(job);
  } catch (error) {
    job.cancel();
    send({ t: "fatal", message: (error as Error).message });
  }
  job.finished();
  await job.released;
  server.close();
  await job.close();
  active = null;
  job.journal.close();
  if (job.discard && job.epitaph !== null) buryJob(runId, job.epitaph);
  else if (job.discard) forgetJob(runId);
  fs.rmSync(socketOf(runId), { force: true });
  // The log goes last: while it is there, the owner still is, sharing results and renewing the box's stay-on for the last time.
  await Promise.all([lingering, job.stayedOn]);
  flushCompileCache();
  fs.rmSync(logOf(runId), { force: true });
  process.exit(0);
}

/**
 * The job a fresh start runs as: the live or uncollected job with the same key
 * when there is one, else `runId`, claimed for the key so that two starts at
 * once make one job. Null: start `runId`'s owner.
 */
function join(runId: string, job: JobKey | null): string | null {
  for (;;) {
    const found = job && findJob(job);
    if (found) return found.runId;
    writeJob(runId, { s: "live", startedAt: Date.now(), pid: process.pid, boot: bootId(), phase: "preparing", linked: false, info: null });
    if (!job || claimJob(job, runId)) return null;
    forgetJob(runId);
  }
}

/**
 * Serves a finished job whose owner has left, from its journal: the client
 * gets what it missed, then says bye (the job is forgotten once no other
 * client that followed it may come back for it) or leaves.
 */
function collect(runId: string, startedAt: number, info: JobInfo) {
  const journal = openJournal(jobDir(runId));
  let heard = 0;
  let finishing = false;
  const out = (line: string) => process.stdout.write(line);
  process.stdout.on("error", () => process.exit(0));
  process.stdin.on("end", () => { if (!finishing) process.exit(0); });
  process.stdin.on("data", lineReader((line) => {
    let message: ReturnType<typeof decodeToBox>;
    try { message = decodeToBox(line); } catch { process.exit(0); }
    if ("frame" in message) {
      heard = Math.max(heard, message.n);
      if (message.frame.t === "bye") {
        finishing = true;
        void collected(runId).finally(() => process.stdout.end(() => process.exit(0)));
      } else if (message.frame.t === "detach") {
        finishing = true;
        process.stdout.end(() => process.exit(0));
      }
      return;
    }
    if (message.t === "hello") {
      const tail = message.client === info.client ? undefined : message.tail;
      if (message.client !== info.client) out(encode({ t: "attached", run: runId, startedAt, phase: "finished", trimmed: tail !== undefined && journal.trims(message.seen, tail) }));
      out(encode({ t: "ack", n: heard, run: runId }));
      for (const entry of journal.read(message.seen, tail)) out(entry.line);
    } else if (message.t === "ack") out(encode({ t: "ack", n: heard, run: runId }));
  }));
}

/**
 * `box.ts run <runId> [new [jobKey]]`: what each ssh link runs. Relays bytes
 * between its stdio and the job's owner. `new` starts the job, or joins the
 * live or uncollected job with the same key; a finished job whose owner has
 * left is served from its journal.
 */
async function relay(requested: string, fresh: boolean, key: JobKey | null) {
  const down = shuttingDown();
  if (down) {
    process.stdout.write(encode({ t: "down", detail: down }), () => process.exit(0));
    return;
  }
  const found = fresh ? join(requested, key) : requested;
  const runId = found ?? requested;
  let socket = await connectTo(socketOf(runId));
  let exited = false;
  if (!socket && found === null) {
    fs.mkdirSync(runsDir(), { recursive: true, mode: 0o700 });
    const log = fs.openSync(logOf(runId), "a");
    const compileCache = process.env.NODE_COMPILE_CACHE || path.join(ROOT, "node-compile-cache");
    let owner: ChildProcess;
    try {
      owner = spawn(process.execPath, [import.meta.filename, "own", runId], { detached: true, cwd: HOME, env: { ...process.env, PATH, NODE_COMPILE_CACHE: compileCache }, stdio: ["ignore", "ignore", log] });
    } finally {
      fs.closeSync(log);
    }
    owner.unref();
    owner.on("exit", () => { exited = true; });
  }
  // A loaded box can take many seconds to start node; only an owner that died is a failure.
  for (let deadline = Date.now() + 60_000, delay = 10; !socket && !exited && Date.now() < deadline && (found === null || isLive(runId, readJob(runId))); delay = Math.min(100, Math.round(delay * 1.5))) {
    await sleep(delay);
    socket = await connectTo(socketOf(runId));
  }
  if (!socket && found === null) {
    forgetJob(runId);
    process.stderr.write(`the run owner did not start; see ${logOf(runId)}\n`);
    process.exit(198);
  }
  if (!socket) {
    const state = readJob(runId);
    if (state?.s === "finished" && state.info) return collect(runId, state.startedAt, state.info);
    const stopped = epitaph(runId);
    process.stdout.write(encode(stopped === null ? { t: "gone", why: state ? "restarted" : "unknown" } : { t: "gone", why: "stopped", detail: stopped }));
    process.exit(0);
  }
  socket.on("error", () => process.exit(0));
  socket.on("close", () => process.exit(0));
  process.stdout.on("error", () => process.exit(0));
  // The client never closes its end: end of input means its ssh is gone. Detach.
  process.stdin.on("end", () => { socket.destroy(); process.exit(0); });
  process.stdin.pipe(socket, { end: false });
  socket.pipe(process.stdout);
}

/** Prints what a one-shot command found as one JSON line; a failure is its message and exit 1. */
const answer = (result: Promise<unknown>) => result.then(
  (value) => { process.stdout.write(JSON.stringify(value) + "\n"); },
  (error: unknown) => { process.stderr.write(`${(error as Error).message}\n`); process.exit(1); },
);

/**
 * A one-shot command that writes what a snapshot or the next run keeps (adopt, seal): refused on a box that is
 * shutting down, where it would be lost at the next resume, so the client wakes the box (or saves later) instead.
 */
const unlessDown = (work: () => Promise<unknown>) => {
  const down = shuttingDown();
  return answer(down ? Promise.reject(new Error(down)) : work());
};

if (import.meta.main) {
  const [command, id, flag, key] = process.argv.slice(2);
  const named = id !== undefined && NAME.test(id);
  if (command === "status") status();
  else if (command === "jobs" && named) process.stdout.write(JSON.stringify(jobsOf(id)) + "\n");
  else if (command === "cancel" && named) process.stdout.write(JSON.stringify({ stopped: stopJob(id, "cancelled") }) + "\n");
  else if (command === "pull" && named && flag !== undefined && NAME.test(flag)) void pull(id, flag);
  else if (command === "adopt" && named && flag !== undefined && NAME.test(flag)) void unlessDown(() => adoptImage(id, flag));
  else if (command === "seal" && sealRequest(process.argv.slice(3))) void unlessDown(() => seal(sealRequest(process.argv.slice(3))!));
  else if (command === "own" && named) void own(id);
  else if (command === "run" && named && (flag === undefined || flag === "new") && (key === undefined || isJobKey(key))) void relay(id, flag === "new", key ?? null);
  else {
    process.stderr.write("usage: box.ts status | jobs <worktreeKey> | cancel <runId> | pull <repoKey> <worktreeKey> | run <runId> [new [jobKey]] | own <runId> | adopt <boxName> <worktreeKey> | seal <boxName> <repoKey> <worktreeKey> <node> <home>\n");
    process.exit(2);
  }
}
