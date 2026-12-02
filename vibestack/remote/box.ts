// The box agent. Each ssh link runs `node ~/.vibestack/agent/<digest>/box.ts
// run <runId> [new]`, a relay between its stdio and the run's socket. The run
// itself belongs to a detached owner (`box.ts own <runId>`) that outlives any
// link, so a dropped connection only detaches. Runs on Linux boxes.
//
// Layout on the box:
//   ~/.vibestack/repos/<repoKey>.git     bare repository; every worktree of the repo shares its objects
//   <same absolute path as the laptop>   the worktree (falls back to ~/vs/<key>)
//   ~/.vibestack/state/<key>/            private snapshot index, setup record, start mark, owned path, lock
//   <laptop home>/.vibestack-depot       stores every worktree shares (depot.ts; else ~/.vibestack/depot)
//   ~/.vibestack/reservations/<run>.json memory admission
//   ~/.vibestack/runs.jsonl              one RunRecord per run
//   ~/.vibestack/runs/<run>.sock         the run owner's socket while the run lasts (.log: its stderr)
//   ~/.vibestack/runs/<run>/             the job: its state and journal (job.ts)
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { depotEnv, depotPaths, gcDepot, openDepot, turboCache } from "./depot.ts";
import {
  bootId, claimJob, findJob, forgetJob, isLive, jobDir, jobsOf, judge, keepOn, openJournal, readJob, runs, runsDir, stopJob, stopWhy, superseded, sweepJobs, writeJob,
  type JobInfo, type Journal, type Lifetime, type StopReason, type StopWhy,
} from "./job.ts";
import { withLock as lockAt } from "./lock.ts";
import { refused, type PackRemote } from "./packs.ts";
import { ensureNode, prepare } from "./prepare.ts";
import { applyDelta, git, IDENTITY, snapshot, withAdded } from "./tree.ts";
import { around, pullPool, seedPool } from "./warm.ts";
import {
  decodeToBox, encode, isJobKey, LEASE_MS, lineReader, PING_MS, type FromBox, type JobKey, type Link, type Outcome, type RunRecord, type RunRequest, type Sha, type ToBox,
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
/** How long an owner whose command ended keeps the box on for its linked client to fetch the result. */
const LINGER_MS = 15 * 60_000;
/** How long a start waits for the jobs it replaced to end, so their ports and memory are free. */
const REPLACE_WAIT_MS = 30_000;
/** Until the start frame arrives only the unconfirmed rule applies. */
const STARTING: Lifetime = { kind: "result", ceilingMs: Infinity, stallMs: Infinity };

const minutes = (ms: number) => Math.round(ms / 60_000);

/** The vibestack.json key that sets `name` for this run's command, and the one for every command. */
const settingOf = (run: RunRequest | null, name: "timeoutMinutes" | "stallMinutes") =>
  (run?.script ? `remote.commands.${run.script}.${name}, or remote.${name} for every command,` : `remote.${name}`);

function stopLine(reason: StopReason | StopWhy, run: RunRequest | null): string {
  const lifetime = run?.needs.lifetime ?? STARTING;
  switch (reason) {
    case "orphaned": return lifetime.kind === "service"
      ? `no client for ${Math.round(lifetime.orphanMs / 3_600_000)} h; stopping it (remote.detachHours in vibestack.json)`
      : `no client confirmed this run within ${Math.round(LEASE_MS / 1000)}s; stopping it`;
    case "ceiling": return `timed out after ${lifetime.kind === "result" ? minutes(lifetime.ceilingMs) : "?"} minutes; a longer limit is ${settingOf(run, "timeoutMinutes")} in vibestack.json`;
    case "stalled": return `stopped: no CPU used and nothing written for ${lifetime.kind === "result" ? minutes(lifetime.stallMs) : "?"} minutes; a longer wait is ${settingOf(run, "stallMinutes")} in vibestack.json`;
    case "cancelled": return "cancelled by `vibestack-remote cancel`";
    case "superseded": return `stopped: a newer start of \`${run?.argv.join(" ") ?? ""}\` in this worktree replaced it`;
  }
}

/**
 * One job, whichever client and ssh link currently carries it. A signal or a
 * cancel that arrives during seeding, setup or admission is never lost, and
 * nothing that runs the user's commands starts before a client has
 * acknowledged the job. Only a client that has acknowledged the job stops it:
 * one that joined another client's job and left before it heard so changes
 * nothing. Its frames go to the journal; the linked client reads them from its
 * cursor.
 */
class Session {
  readonly runId: string;
  readonly startedAt = Date.now();
  readonly journal: Journal;
  run: RunRequest | null = null;
  cancelled = false;
  /** Nobody can want this job's result: it is forgotten when the owner leaves. */
  discard = false;
  /** Resolves when the box's last stay-on renewal for this job is over. */
  stayedOn: Promise<void> = Promise.resolve();
  pendingSignals: NodeJS.Signals[] = [];
  stdin: Buffer[] = [];
  stdinEnded = false;
  child: ChildProcess | null = null;
  readonly children = new Set<number>();
  onPushed: (state: Sha, ref: string) => void = () => undefined;
  /** Resolves when the run is cancelled, for racing against waits. */
  readonly whenCancelled: Promise<void>;
  /** Resolves on a client's first acknowledgement. */
  readonly confirmed: Promise<void>;
  /** Resolves when the job is over and no client still wants its owner: it said bye, left, or lingered too long. */
  readonly released: Promise<void>;
  private readonly tick: NodeJS.Timeout;
  private startWaiter: ((run: RunRequest | null) => void) | null = null;
  private markCancelled: () => void = () => undefined;
  private markConfirmed: () => void = () => undefined;
  private markReleased: () => void = () => undefined;
  private isConfirmed = false;
  private phase: "preparing" | "running" = "preparing";
  private exitCode: number | null = null;
  private servedAt: number | null = null;
  private byeSeen = false;
  private closed = false;
  /** The client that started the job; the one whose link carries it now; the ones it replaced, which get `taken`. */
  private starter: string | null = null;
  private client: string | null = null;
  private readonly retired = new Set<string>();
  /** The clients that have acknowledged the job, on any of their links. */
  private readonly heardBy = new Set<string>();
  /** The last frame of the current client applied. */
  private heard = 0;
  private link: net.Socket | null = null;
  /** The last journal frame handed to the current link. */
  private cursor = 0;
  private tail: number | undefined;
  /** The current link's buffer is full; writing resumes on 'drain'. */
  private draining = false;
  private lastDrain = performance.now();
  private lastClientAt = Date.now();
  private lastProgressAt = Date.now();
  private cpu = 0;

  constructor(runId: string) {
    this.runId = runId;
    this.journal = openJournal(jobDir(runId));
    this.whenCancelled = new Promise((resolve) => { this.markCancelled = resolve; });
    this.confirmed = new Promise((resolve) => { this.markConfirmed = resolve; });
    this.released = new Promise((resolve) => { this.markReleased = resolve; });
    // Checked after pending I/O: a tick delayed by a blocked loop must not
    // count the client's queued, unread lines as silence.
    this.tick = setInterval(() => setImmediate(() => this.check()), Math.min(5000, Math.max(50, LEASE_MS / 4)));
    this.save();
  }

  send(frame: FromBox) {
    if (this.closed) return;
    if (frame.t === "out" || frame.t === "err") this.lastProgressAt = Date.now();
    if (frame.t === "exit") this.exitCode = frame.record.exitCode;
    this.journal.append(frame);
    this.pump();
  }

  say(text: string) { this.send({ t: "err", data: Buffer.from(text).toString("base64") }); }

  /** Takes a new connection from a relay; it carries the job once it says hello. */
  attach(socket: net.Socket) {
    socket.on("error", () => undefined);
    // A relay never half-closes: its end means its client is gone, even while the job writes nothing.
    socket.on("end", () => socket.destroy());
    socket.on("close", () => { if (this.link === socket) this.unlink(); });
    socket.on("data", lineReader((line) => {
      if (socket.destroyed) return;
      let message: ReturnType<typeof decodeToBox>;
      try { message = decodeToBox(line); } catch { socket.destroy(); return; }
      if ("frame" in message) {
        if (this.link !== socket) { socket.destroy(); return; }
        this.lastClientAt = Date.now();
        if (message.n <= this.heard) return;
        if (message.n > this.heard + 1) { socket.destroy(); return; }
        this.heard = message.n;
        this.apply(message.frame);
        return;
      }
      if (message.t === "hello") { this.hello(socket, message); return; }
      if (this.link !== socket) { socket.destroy(); return; }
      this.lastClientAt = Date.now();
      if (message.t === "ack") {
        this.isConfirmed = true;
        if (this.client !== null) this.heardBy.add(this.client);
        this.markConfirmed();
        socket.write(encode({ t: "ack", n: this.heard, run: this.runId }));
        return;
      }
      socket.destroy();
    }));
  }

  firstRun(): Promise<RunRequest | null> {
    if (this.run || this.cancelled) return Promise.resolve(this.run);
    return new Promise((resolve) => { this.startWaiter = resolve; });
  }

  /**
   * Stops the job by its Lifetime, a cancel or a newer start, saying why. Only a check that ran
   * into its ceiling or stalled is kept for the next client: it explains why there is no result.
   */
  stop(reason: StopReason | StopWhy) {
    if (this.cancelled || this.servedAt !== null) return;
    this.discard ||= this.phase === "preparing" || (reason !== "ceiling" && reason !== "stalled");
    this.say(`[remote] ${stopLine(reason, this.run)}\n`);
    this.cancel();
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

  /** The command runs: what `vibestack-remote runs` and an attaching client are told. */
  running() {
    this.phase = "running";
    this.save();
  }

  /**
   * The job is over on this side; the owner leaves once its client is done or gone, keeping a check's
   * result on disk. A dev server that ended leaves nothing to collect: the next start runs it.
   */
  finished() {
    this.servedAt = Date.now();
    this.discard ||= this.run?.needs.lifetime.kind === "service";
    this.save();
    this.maybeRelease();
  }

  /** Flushes the last frames to the current link, then closes it. */
  close(): Promise<void> {
    clearInterval(this.tick);
    this.closed = true;
    const link = this.link;
    return link ? new Promise((resolve) => { link.end(resolve); setTimeout(resolve, 5000).unref(); }) : Promise.resolve();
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

  /** A client opens a link: its own reconnect resumes, a new client takes the job over, a replaced one is told so. */
  private hello(socket: net.Socket, { seen, client, tail }: Extract<Link, { t: "hello" }>) {
    if (this.retired.has(client)) { socket.end(encode({ t: "taken" })); return; }
    if (this.link && this.link !== socket) this.link.destroy();
    this.starter ??= client;
    if (this.client !== client) {
      if (this.client !== null) this.retired.add(this.client);
      this.client = client;
      this.heard = 0;
    }
    this.link = socket;
    this.cursor = seen;
    this.tail = tail;
    this.draining = false;
    this.lastClientAt = Date.now();
    this.lastDrain = performance.now();
    if (client !== this.starter) socket.write(encode({ t: "attached", run: this.runId, startedAt: this.startedAt, phase: this.servedAt === null ? this.phase : "finished" }));
    socket.write(encode({ t: "ack", n: this.heard, run: this.runId }));
    this.save();
    this.pump();
  }

  private apply(frame: ToBox) {
    switch (frame.t) {
      case "start":
        if (this.run) break;
        this.run = frame.run;
        this.save();
        if (frame.run.stayOn) this.stayedOn = keepOn(frame.run.stayOn, this.released, (by, why) => this.send({ t: "stay-on", by, why }));
        this.startWaiter?.(frame.run);
        break;
      case "pushed": this.onPushed(frame.state, frame.ref); break;
      case "signal": if (this.heardByClient()) this.signal(frame.name); break;
      // The command reads its input once: a client that joined the job would feed it a second copy.
      case "stdin": if (this.client === this.starter) this.toChild(Buffer.from(frame.data, "base64")); break;
      case "stdin-end": this.endStdin(); break;
      case "detach": {
        const link = this.link;
        this.unlink();
        link?.end();
        break;
      }
      case "bye":
        if (!this.heardByClient()) break;
        this.byeSeen = true;
        this.discard = true;
        this.cancel();
        this.maybeRelease();
        break;
    }
  }

  private heardByClient() { return this.client !== null && this.heardBy.has(this.client); }

  private check() {
    if (this.link && this.draining && performance.now() - this.lastDrain > STALL_MS) this.link.destroy();
    if (this.link && Date.now() - this.lastClientAt > SILENT_MS) this.link.destroy();
    if (this.servedAt !== null) {
      if (Date.now() - this.servedAt > LINGER_MS) this.markReleased();
      return;
    }
    if (this.cancelled) return;
    this.sampleProgress();
    const clock = { startedAt: this.startedAt, lastClientAt: this.lastClientAt, lastProgressAt: this.lastProgressAt, confirmed: this.isConfirmed };
    const verdict = judge(clock, this.run?.needs.lifetime ?? STARTING, Date.now());
    if (verdict.kind === "stop") this.stop(verdict.reason);
  }

  /**
   * Progress is CPU time gained by any of the job's processes, or output (see send).
   * A job with no process yet waits on its client's push or on the box's memory:
   * until it has one, a linked client is progress too.
   */
  private sampleProgress() {
    const table = processes();
    let cpu = 0;
    for (const sid of this.children) for (const p of members(sid, table).values()) cpu += p.cpu;
    if (cpu !== this.cpu || (this.children.size === 0 && this.link)) this.lastProgressAt = Date.now();
    this.cpu = cpu;
  }

  private unlink() {
    this.link = null;
    this.draining = false;
    this.save();
    this.maybeRelease();
  }

  private maybeRelease() {
    if (this.servedAt !== null && (this.byeSeen || !this.link)) this.markReleased();
  }

  /** Records the job for other processes, unless one of them has forgotten it (`vibestack-remote cancel` of a finished job). */
  private save() {
    if (this.closed || !fs.existsSync(jobDir(this.runId))) return;
    const run = this.run;
    const info: JobInfo | null = run && this.starter
      ? { job: run.job, key: run.key, cwd: run.cwd, script: run.script, argv: run.argv, tree: run.tree, kind: run.needs.lifetime.kind, client: this.starter }
      : null;
    writeJob(this.runId, this.servedAt === null
      ? { s: "live", startedAt: this.startedAt, pid: process.pid, boot: bootId(), phase: this.phase, linked: this.link !== null, info }
      : { s: "finished", startedAt: this.startedAt, at: this.servedAt, exitCode: this.exitCode, info });
  }

  /** Hands the link the journal frames after its cursor, as fast as it takes them. */
  private pump() {
    const link = this.link;
    if (!link || this.draining) return;
    const tail = this.tail;
    this.tail = undefined;
    for (const entry of this.journal.read(this.cursor, tail)) {
      this.cursor = entry.n;
      if (!link.write(entry.line)) {
        this.draining = true;
        link.once("drain", () => {
          if (this.link !== link) return;
          this.draining = false;
          this.lastDrain = performance.now();
          this.pump();
        });
        return;
      }
    }
    this.lastDrain = performance.now();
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

async function ensureRepo(run: RunRequest, bare: string) {
  if (fs.existsSync(path.join(bare, "HEAD"))) return;
  fs.mkdirSync(bare, { recursive: true });
  await git(bare, ["init", "-q", "--bare"]);
  await git(bare, ["config", "gc.auto", "0"]);
  await git(bare, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  if (!run.origin || !/^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._/-]+$/.test(run.origin)) return;
  send({ t: "phase", phase: "seeding", detail: `fetching history from ${run.origin}` });
  try {
    await git(bare, ["fetch", "-q", "--no-tags", run.origin, "+refs/heads/*:refs/remotes/origin/*"], {
      env: { GIT_TERMINAL_PROMPT: "0", ...askpassEnv(run) },
    });
  } catch (error) {
    say(`[remote] could not fetch ${run.origin} (${(error as Error).message.split("\n")[0]}); the first sync uploads history instead\n`);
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

/** Moves the box worktree to `state`, rewriting only the laptop's news. */
async function materialize(run: RunRequest, bare: string, wt: string, state: Sha) {
  const inRef = `refs/vs/${run.key}/in`;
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
  if (run.head && hasCommit(bare, run.head) && fs.readFileSync(headFile, { encoding: "utf8", flag: "a+" }).trim() !== run.head) {
    await git(wt, ["update-ref", "--no-deref", "HEAD", run.head]);
    await git(wt, ["reset", "-q", run.head]);
    if (fs.existsSync(path.join(wt, ".gitmodules"))) {
      send({ t: "phase", phase: "worktree", detail: "updating submodules" });
      const update = (depth: string[]) => git(wt, ["submodule", "update", "--init", "--recursive", ...depth], { env: { GIT_TERMINAL_PROMPT: "0", ...askpassEnv(run) } });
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

/** Lets git fetch with the run's GitHub token (first runs only); the token stays in this process's environment. */
function askpassEnv(run: RunRequest): Record<string, string> {
  if (!run.originToken) return {};
  const askpass = path.join(ROOT, "askpass.sh");
  fs.writeFileSync(askpass, "#!/bin/sh\ncase \"$1\" in Username*) echo x-access-token ;; *) echo \"$VS_GIT_TOKEN\" ;; esac\n", { mode: 0o700 });
  return { GIT_ASKPASS: askpass, VS_GIT_TOKEN: run.originToken };
}

// ------------------------------------------------------------- setup

/** Setup, provision and start commands get the run's limit, so an install cannot take the box down either. */
function runShell(session: Session, command: string, cwd: string, env: NodeJS.ProcessEnv, limit: number): Promise<number> {
  return new Promise((resolve) => {
    if (session.cancelled) { resolve(130); return; }
    const argv = canScope() ? inScope(limit, ["bash", "-c", command]) : ["bash", "-c", command];
    const child = session.spawnTracked(argv[0]!, argv.slice(1), { cwd, env, stdin: false });
    const forward = (chunk: Buffer) => send({ t: "err", data: chunk.toString("base64") });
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

interface Reservation { pid: number; group?: number; boot?: string; bytes: number; worktree: string; argv: readonly string[]; started: number }

const reservations = () => path.join(ROOT, "reservations");

function liveReservations(): Reservation[] {
  fs.mkdirSync(reservations(), { recursive: true });
  return fs.readdirSync(reservations()).flatMap((name) => {
    const file = path.join(reservations(), name);
    try {
      const reservation = JSON.parse(fs.readFileSync(file, "utf8")) as Reservation;
      if (runs(reservation.pid, path.basename(name, ".json"))) return [reservation];
      // Its owner died with the command still running: stop the command too, unless a reboot reused the ids.
      if (reservation.group && reservation.boot && reservation.boot === bootId()) killGroup(reservation.group, "SIGKILL");
      fs.rmSync(file, { force: true });
    } catch { /* being written */ }
    return [];
  });
}

const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);

/**
 * Waits until the live reservations plus this one fit. A run alone always
 * starts. After MEMORY_WAIT_MS a run starts anyway, limited to the room left
 * (at least 1 GB), so it cannot push the runs already going out of memory.
 * Resolves with the time waited and the limit the run starts with.
 */
async function admit(session: Session, runId: string, reservation: Reservation, limit: number): Promise<{ waitedMs: number; limit: number }> {
  const started = Date.now();
  const total = ceiling();
  let granted = limit;
  let told = "";
  for (;;) {
    if (session.cancelled) return { waitedMs: Date.now() - started, limit };
    const admitted = await withLock(ROOT, () => {
      const live = liveReservations();
      const reserved = live.reduce((sum, r) => sum + r.bytes, 0);
      const overdue = Date.now() - started > MEMORY_WAIT_MS;
      if (live.length === 0 || reserved + reservation.bytes <= total || overdue) {
        if (overdue && live.length && reserved + reservation.bytes > total) {
          granted = Math.min(limit, Math.max(total - reserved, 1024 ** 3));
          say(`[remote] no room after ${Math.round(MEMORY_WAIT_MS / 60_000)} min (${gb(reserved)} of ${gb(total)} GB reserved); starting with a ${gb(granted)} GB limit\n`);
        }
        fs.writeFileSync(path.join(reservations(), `${runId}.json`), JSON.stringify({ ...reservation, bytes: Math.min(reservation.bytes, granted) }));
        return true;
      }
      const detail = `need ${gb(reservation.bytes)} GB; ${gb(reserved)} of ${gb(total)} GB reserved by ${live.length} run(s)`;
      if (detail !== told) {
        told = detail;
        send({ t: "phase", phase: "waiting", detail });
      }
      return false;
    });
    if (admitted) return { waitedMs: Date.now() - started, limit: granted };
    await sleep(1000);
  }
}

const PAGE = 4096;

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

/** $1: accounting file prefix; the rest: the command. Exits with the command's code. */
const SCOPE_WRAPPER = 'record="$1"; shift; "$@"; code=$?; cg="/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup | head -n1)"; '
  + 'cat "$cg/memory.peak" > "$record.peak" 2>/dev/null; cat "$cg/memory.events" > "$record.events" 2>/dev/null; exit $code';

function readAccounting(prefix: string): { peak: number; oomKills: number } {
  const read = (suffix: string) => { try { return fs.readFileSync(prefix + suffix, "utf8"); } catch { return ""; } };
  const peak = Number(read(".peak").trim()) || 0;
  const oomKills = Number(read(".events").match(/^oom_kill (\d+)/m)?.[1] ?? 0);
  fs.rmSync(prefix + ".peak", { force: true });
  fs.rmSync(prefix + ".events", { force: true });
  return { peak, oomKills };
}

const SLICE = "vs.slice";
/** Most a single run may use, and all runs together: the rest stays for sshd and the agent. */
const ceiling = () => Math.floor(capacity() * 0.9);
let scopes: boolean | null = null;

/**
 * User scopes outlive a dropped ssh session only when the user's systemd
 * manager lingers. Every scope goes in one slice capped below RAM, so runs
 * whose limits add up past it OOM-kill runs, never sshd or the agent.
 */
function canScope(): boolean {
  if (scopes !== null) return scopes;
  const boot = bootId();
  const limit = ceiling();
  const cacheFile = boot ? path.join(ROOT, `scoped-${boot}-${limit}`) : "";
  if (cacheFile) {
    try {
      const cached = fs.readFileSync(cacheFile, "utf8").trim();
      if (cached === "1" || cached === "0") return (scopes = cached === "1");
    } catch { /* probe below */ }
  }
  scopes = fs.existsSync(`/var/lib/systemd/linger/${os.userInfo().username}`) &&
    spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--collect", "-p", "MemoryMax=64M", "--", "true"], { stdio: "ignore", timeout: 10_000 }).status === 0;
  if (scopes) spawnSync("systemctl", ["--user", "set-property", "--runtime", SLICE, `MemoryMax=${limit}`, "MemorySwapMax=0"], { stdio: "ignore", timeout: 10_000 });
  if (cacheFile) {
    try {
      fs.mkdirSync(ROOT, { recursive: true });
      for (const name of fs.readdirSync(ROOT)) {
        if (name.startsWith("scoped-") && path.join(ROOT, name) !== cacheFile) fs.rmSync(path.join(ROOT, name), { force: true });
      }
      fs.writeFileSync(cacheFile, scopes ? "1\n" : "0\n");
    } catch { /* optional cache */ }
  }
  return scopes;
}

const MAX_RUNS_LOG_BYTES = 5 * 1024 * 1024;
const KEEP_RUNS_LOG_LINES = 5000;
function appendRunsLog(file: string, entry: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(entry) + "\n");
  try {
    if (fs.statSync(file).size <= MAX_RUNS_LOG_BYTES) return;
    const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
    const kept = lines.slice(-KEEP_RUNS_LOG_LINES).join("\n") + "\n";
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, kept);
    fs.renameSync(tmp, file);
  } catch { /* best-effort rotation */ }
}

const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const AGENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
function runBoxMaintenance(bare: string) {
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
    if (!fs.existsSync(agentsDir)) return;
    const currentAgent = path.basename(import.meta.dirname);
    for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
      if (entry.name === currentAgent) continue;
      const full = path.join(agentsDir, entry.name);
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (stat && now - stat.mtimeMs > AGENT_RETENTION_MS) fs.rmSync(full, { recursive: true, force: true });
    }
  } catch { /* best-effort agent prune */ }
}

/** OOMPolicy=continue keeps systemd from SIGTERMing the rest of the scope when the kernel kills a process. */
const inScope = (limit: number, argv: readonly string[], unit?: string) => [
  "systemd-run", "--user", "--scope", "--quiet", "--collect", `--slice=${SLICE}`, ...(unit ? [`--unit=${unit}`] : []),
  "-p", `MemoryMax=${limit}`, "-p", "MemorySwapMax=0", "-p", "OOMPolicy=continue", "--", ...argv,
];

/** Keeps `current` and the newest refs under a prefix, `keep` in all: ref names lead with their run's time, and snapshot commits all share one date. */
async function pruneRefs(bare: string, prefix: string, keep: number, current: string) {
  const refs = (await git(bare, ["for-each-ref", "--sort=-refname", "--format=%(refname)", prefix])).toString().split("\n").filter((ref) => ref && ref !== current);
  for (const ref of refs.slice(keep - 1)) await git(bare, ["update-ref", "-d", ref]);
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
    peakBytes: 0, cgroupPeakBytes: 0, boxMemoryBytes: capacity(), endedAt: new Date().toISOString(), ...extra,
  });
  const stop = () => send({ t: "exit", record: record("cancelled", 130) });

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

  await ensureRepo(run, bare);
  if (session.cancelled) return stop();
  if (!hasCommit(bare, run.state)) {
    const arrived = new Promise<void>((resolve) => { awaited = { state: run.state, resolve }; });
    send({ t: "need", state: run.state, repo: `~/.vibestack/repos/${run.repoKey}.git` });
    await Promise.race([arrived, session.whenCancelled]);
    if (session.cancelled) return stop();
    if (!hasCommit(bare, run.state)) throw new Error("the client did not push the worktree state");
  }
  const wt = worktreeDir(run, stateDir);
  let current = run.state;
  await withLock(stateDir, () => materialize(run, bare, wt, current));
  send({ t: "synced", state: current });
  // Setup and the command run the user's code: only for a client that has heard this run.
  await Promise.race([session.confirmed, session.whenCancelled]);
  if (session.cancelled) return stop();
  const replaced = superseded(runId, { key: run.key, cwd: run.cwd, script: run.script, argv: run.argv, tree: run.tree, kind: run.needs.lifetime.kind })
    .filter((older) => stopJob(older.runId, "superseded"));
  for (const older of replaced) say(`[remote] replaced run ${older.runId} (started ${minutes(Date.now() - older.startedAt)}m ago)\n`);
  for (const deadline = Date.now() + REPLACE_WAIT_MS; Date.now() < deadline && !session.cancelled && replaced.some((older) => isLive(older.runId, readJob(older.runId)));) await sleep(200);
  if (session.cancelled) return stop();

  if (run.needs.memoryBytes > limit) say(`[remote] ${run.script ?? run.argv[0]} asks for ${gb(run.needs.memoryBytes)} GB but this box has ${gb(capacity())} GB; running with a ${gb(limit)} GB limit\n`);
  const depot = openDepot(run.home, wt);
  const [shared, nodeBin] = await Promise.all([sharedCache(run, wt), ensureNode(run.needs.node)]);
  if (session.cancelled) return stop();
  const tools = depotEnv({ depot, repoKey: run.repoKey, nodeBin, path: PATH });
  const compileCache = process.env.NODE_COMPILE_CACHE || path.join(ROOT, "node-compile-cache");
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_COMPILE_CACHE: compileCache, ...tools, ...shared.turbo, ...systemChrome(), ...run.env, PATH: tools.PATH, VIBESTACK_REMOTE_SIDE: "1", VIBESTACK_REMOTE_RUN: runId };
  const initial = await pullPool({ depot, repoKey: run.repoKey, node: run.needs.node, packs: shared.packs, say });
  if (session.cancelled) return stop();
  const seeded = seedPool(depotPaths(depot, run.repoKey).pool, wt, depot.store);
  // No terminal here: installers must not stop to ask (pnpm's "remove node_modules?").
  const setupEnv = { ...env, CI: env.CI ?? "true" };
  const setupCode = await prepare({
    run, worktree: wt, stateDir, depot, boot: bootId(), say, stopped: () => session.cancelled,
    shell: (command) => runShell(session, command, wt, setupEnv, limit),
    phase: (phase, detail) => send({ t: "phase", phase, detail }),
  });
  if (session.cancelled) return stop();
  if (setupCode !== 0) {
    say(`[remote] setup failed with exit ${setupCode}\n`);
    send({ t: "exit", record: record("failed", setupCode) });
    return;
  }
  const setupMs = Date.now() - began;

  const wanted = Math.min(limit, run.needs.watch ? WATCH_RESERVATION : run.needs.reserveBytes);
  const admission = await admit(session, runId, { pid: process.pid, boot: bootId(), bytes: wanted, worktree: run.worktree, argv: run.argv, started: Date.now() }, limit);
  const { waitedMs } = admission;
  limit = admission.limit;
  const reserve = Math.min(wanted, limit);
  const reservationFile = path.join(reservations(), `${runId}.json`);
  if (session.cancelled) { fs.rmSync(reservationFile, { force: true }); return stop(); }

  const scoped = canScope();
  // In a scope, a small wrapper outlives the command so it can read the scope's
  // exact peak and OOM count before the scope disappears.
  const accounting = path.join(stateDir, `run-${runId}`);
  const argv = scoped ? inScope(limit, ["/bin/sh", "-c", SCOPE_WRAPPER, "vs-run", accounting, ...run.argv], `vs-${runId}`) : [...run.argv];
  const startedRun = Date.now();
  const missing = cannotStart(run.argv[0]!, path.join(wt, run.cwd), env.PATH ?? "");
  const child = missing ? null : session.spawnTracked(argv[0]!, argv.slice(1), { cwd: path.join(wt, run.cwd), env, stdin: true });
  const spawnError = missing ?? (child && await new Promise<NodeJS.ErrnoException | null>((resolve) => { child.once("spawn", () => resolve(null)); child.once("error", resolve); }));
  if (!child || spawnError || !child.pid) {
    fs.rmSync(reservationFile, { force: true });
    say(`[remote] cannot run ${run.argv[0]} in ${run.cwd || "."}: ${spawnError?.message ?? "no process"}\n`);
    const failed = record("failed", spawnError?.code === "ENOENT" ? 127 : 126, { waitedMs, setupMs });
    appendRunsLog(path.join(ROOT, "runs.jsonl"), { ...failed, scoped });
    send({ t: "exit", record: failed });
    return;
  }
  const pgid = child.pid;
  session.running();
  fs.writeFileSync(reservationFile, JSON.stringify({ pid: process.pid, group: pgid, boot: bootId(), bytes: reserve, worktree: run.worktree, argv: run.argv, started: startedRun } satisfies Reservation));
  for (const name of session.pendingSignals.splice(0)) killGroup(pgid, name);
  child.stdout!.on("data", (chunk: Buffer) => send({ t: "out", data: chunk.toString("base64") }));
  child.stderr!.on("data", (chunk: Buffer) => send({ t: "err", data: chunk.toString("base64") }));

  let syncing = Promise.resolve();
  applyLive = () => {
    syncing = syncing.then(async () => {
      const next = live;
      if (!next || next.state === current || !hasCommit(bare, next.state)) return;
      await withLock(stateDir, () => materialize(run, bare, wt, next.state));
      current = next.state;
      await git(bare, ["update-ref", "-d", next.ref]).catch(() => undefined);
      send({ t: "synced", state: current });
    }).catch((error: unknown) => say(`[remote] live sync failed: ${(error as Error).message}\n`));
  };
  applyLive();

  let peak = 0;
  let open = new Set<number>();
  const watchPorts = Boolean(run.needs.watch || run.env.VIBESTACK_REMOTE_PORTS);
  const pollMs = watchPorts || !scoped ? 1000 : 3000;
  const monitor = setInterval(() => {
    const group = [...members(pgid)];
    peak = Math.max(peak, group.reduce((sum, [, p]) => sum + p.rss, 0));
    if (watchPorts) {
      const ports = listeningPorts(group.map(([pid]) => pid));
      for (const port of ports) if (!open.has(port)) send({ t: "port", port, open: true });
      for (const port of open) if (!ports.has(port)) send({ t: "port", port, open: false });
      open = ports;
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
  clearInterval(monitor);
  // Whatever of the session ignored SIGTERM goes now, before its memory is released.
  for (let tries = 0; tries < 30 && members(pgid).size; tries++) await sleep(100);
  if (members(pgid).size) killGroup(pgid, "SIGKILL");
  fs.rmSync(reservationFile, { force: true });
  settled();
  await syncing;
  const warm = await warming.report;
  const exitCode = code ?? 128 + (signal ? os.constants.signals[signal] : 0);
  const measured = readAccounting(accounting);
  const outcome: Outcome = session.cancelled ? "cancelled" : measured.oomKills > 0 || (!scoped && exitCode === 137 && peak >= limit * 0.85) ? "oom" : "exited";

  // Outputs: what the box worktree now holds beyond the last synced state.
  await withLock(stateDir, async () => {
    const result = await snapshot({ worktree: wt, indexFile: path.join(stateDir, "index") }, { include: [...run.needs.include, ...run.needs.outputs], maxFileBytes: MAX_FILE_BYTES });
    // The laptop holds its pushed state plus the outputs it last applied, which it never sends back.
    const delivered = run.delivered && hasCommit(bare, run.delivered) ? run.delivered : current;
    const laptop = await withAdded(bare, current, delivered, (file) => run.needs.outputs.some((glob) => path.matchesGlob(file, glob)));
    if (result.tree === laptop.tree) return;
    const commit = laptop.commit === current ? result.commit : (await git(bare, ["commit-tree", result.tree, "-p", laptop.commit, "-m", "vibestack remote outputs"], { env: IDENTITY })).toString().trim();
    const outRef = `refs/vs/${run.key}/out/${runId}`;
    await git(bare, ["update-ref", outRef, commit]);
    await pruneRefs(bare, `refs/vs/${run.key}/out/`, 20, outRef);
    // The box now assumes the laptop takes these outputs; a later revert there is real news.
    await git(bare, ["update-ref", `refs/vs/${run.key}/in`, commit]);
    send({ t: "result", base: laptop.commit, result: commit, ref: outRef });
  });

  const final = record(outcome, outcome === "cancelled" ? 130 : exitCode, { waitedMs, setupMs, durationMs: Date.now() - startedRun, peakBytes: peak, cgroupPeakBytes: measured.peak, warm });
  appendRunsLog(path.join(ROOT, "runs.jsonl"), { ...final, scoped });
  runBoxMaintenance(bare);
  send({ t: "exit", record: final });
  lingering = Promise.allSettled([warming.shared, gcDepot(depot.root, Date.now())]);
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
  if (!await listen(server, socketOf(runId))) process.exit(0);
  const job = new Session(runId);
  session = active = job;
  process.on("uncaughtException", (error) => {
    job.cancel();
    send({ t: "fatal", message: error.message });
    job.finished();
  });
  process.on("SIGUSR2", () => job.stop(stopWhy(runId)));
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
  if (job.discard) forgetJob(runId);
  fs.rmSync(socketOf(runId), { force: true });
  // The log goes last: while it is there, the owner still is, sharing results and renewing the box's stay-on for the last time.
  await Promise.all([lingering, job.stayedOn]);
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
 * gets what it missed, then says bye (the job is forgotten) or leaves.
 */
function collect(runId: string, startedAt: number, info: JobInfo) {
  const journal = openJournal(jobDir(runId));
  let heard = 0;
  const out = (line: string) => process.stdout.write(line);
  process.stdout.on("error", () => process.exit(0));
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("data", lineReader((line) => {
    let message: ReturnType<typeof decodeToBox>;
    try { message = decodeToBox(line); } catch { process.exit(0); }
    if ("frame" in message) {
      heard = Math.max(heard, message.n);
      if (message.frame.t === "bye") forgetJob(runId);
      if (message.frame.t === "bye" || message.frame.t === "detach") process.stdout.end(() => process.exit(0));
      return;
    }
    if (message.t === "hello") {
      if (message.client !== info.client) out(encode({ t: "attached", run: runId, startedAt, phase: "finished" }));
      out(encode({ t: "ack", n: heard, run: runId }));
      for (const entry of journal.read(message.seen, message.tail)) out(entry.line);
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
  const found = fresh ? join(requested, key) : requested;
  const runId = found ?? requested;
  let socket = await connectTo(socketOf(runId));
  let exited = false;
  if (!socket && found === null) {
    fs.mkdirSync(runsDir(), { recursive: true, mode: 0o700 });
    const log = fs.openSync(logOf(runId), "a");
    const compileCache = process.env.NODE_COMPILE_CACHE || path.join(ROOT, "node-compile-cache");
    const owner = spawn(process.execPath, [import.meta.filename, "own", runId], { detached: true, cwd: HOME, env: { ...process.env, PATH, NODE_COMPILE_CACHE: compileCache }, stdio: ["ignore", "ignore", log] });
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
    process.stdout.write(encode({ t: "gone", why: state ? "restarted" : "unknown" }));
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

if (import.meta.main) {
  const [command, id, flag, key] = process.argv.slice(2);
  const named = id !== undefined && NAME.test(id);
  if (command === "status") status();
  else if (command === "jobs" && named) process.stdout.write(JSON.stringify(jobsOf(id)) + "\n");
  else if (command === "cancel" && named) process.stdout.write(JSON.stringify({ stopped: stopJob(id, "cancelled") }) + "\n");
  else if (command === "own" && named) void own(id);
  else if (command === "run" && named && (flag === undefined || flag === "new") && (key === undefined || isJobKey(key))) void relay(id, flag === "new", key ?? null);
  else {
    process.stderr.write("usage: box.ts status | jobs <worktreeKey> | cancel <runId> | run <runId> [new [jobKey]] | own <runId>\n");
    process.exit(2);
  }
}
