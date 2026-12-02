// The box agent. Each ssh link runs `node ~/.vibestack/agent/<digest>/box.ts
// run <runId> [new]`, a relay between its stdio and the run's socket. The run
// itself belongs to a detached owner (`box.ts own <runId>`) that outlives any
// link, so a dropped connection only detaches. Runs on Linux boxes.
//
// Layout on the box:
//   ~/.vibestack/repos/<repoKey>.git     bare repository; every worktree of the repo shares its objects
//   <same absolute path as the laptop>   the worktree (falls back to ~/vs/<key>)
//   ~/.vibestack/state/<key>/            private snapshot index, setup digest, owned path, lock
//   ~/.vibestack/reservations/<run>.json memory admission
//   ~/.vibestack/runs.jsonl              one RunRecord per run
//   ~/.vibestack/runs/<run>.sock         the run owner's socket while the run lasts (.log: its stderr)
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { withLock as lockAt } from "./lock.ts";
import { applyDelta, expandIncludeAsync, git, IDENTITY, snapshot, withAdded } from "./tree.ts";
import { decodeToBox, encode, LEASE_MS, lineReader, type FromBox, type Outcome, type RunRecord, type RunRequest, type Sha, type ToBox } from "./wire.ts";

const HOME = os.homedir();
const ROOT = path.join(HOME, ".vibestack");
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MEMORY_WAIT_MS = Number(process.env.VS_MEMORY_WAIT_MS ?? 10 * 60_000);
const WATCH_RESERVATION = 2 * 1024 ** 3;
const PATH = [path.join(ROOT, "node", "bin"), path.join(HOME, ".local", "bin"), process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"].join(":");
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** The run this process owns; frames go through it to whichever link is attached. */
let active: Session | null = null;
const send = (frame: FromBox): void => { active?.send(frame); };
const say = (text: string): void => { active?.say(text); };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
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

/** A frame sent to the client and not yet acknowledged by it. */
interface Unacked { readonly n: number; readonly line: string; readonly bytes: number; readonly droppable: boolean }

/** Unacknowledged frames kept for a reattaching client; only output is ever dropped. */
const RING_BYTES = 64 * 1024 * 1024;
/** A link that takes no output for this long is stalled: drop it, the client reconnects and replays. */
const STALL_MS = 60_000;

/**
 * One run, whichever ssh link currently carries it. Everything the client can
 * say is handled from the first byte: a signal or a cancel that arrives during
 * seeding, setup or admission is never lost, and nothing that runs the user's
 * commands starts before the client has acknowledged this run.
 */
class Session {
  readonly runId: string;
  cancelled = false;
  /** The client went quiet for the whole lease. */
  abandoned = false;
  pendingSignals: NodeJS.Signals[] = [];
  stdin: Buffer[] = [];
  stdinEnded = false;
  child: ChildProcess | null = null;
  readonly children = new Set<number>();
  onPushed: (state: Sha, ref: string) => void = () => undefined;
  /** Resolves when the run is cancelled, for racing against waits. */
  readonly whenCancelled: Promise<void>;
  /** Resolves on the client's first acknowledgement. */
  readonly confirmed: Promise<void>;
  /** Resolves when the run is over and the client is done with it, or gone. */
  readonly released: Promise<void>;
  private readonly leaseMs: number;
  private readonly lease: NodeJS.Timeout;
  private startWaiter: ((run: RunRequest | null) => void) | null = null;
  private start: RunRequest | null = null;
  private markCancelled: () => void = () => undefined;
  private markConfirmed: () => void = () => undefined;
  private markReleased: () => void = () => undefined;
  private sent = 0;
  private heard = 0;
  private ring: Unacked[] = [];
  private ringBytes = 0;
  private link: net.Socket | null = null;
  /** The last ring frame handed to the current link. */
  private cursor = 0;
  /** The current link's buffer is full; writing resumes on 'drain'. */
  private draining = false;
  private lastProgress = performance.now();
  private lastHeard = performance.now();
  private served = false;
  private byeSeen = false;

  constructor(runId: string, leaseMs: number) {
    this.runId = runId;
    this.leaseMs = leaseMs;
    this.whenCancelled = new Promise((resolve) => { this.markCancelled = resolve; });
    this.confirmed = new Promise((resolve) => { this.markConfirmed = resolve; });
    this.released = new Promise((resolve) => { this.markReleased = resolve; });
    // Checked after pending I/O: a tick delayed by a blocked loop must not
    // count the client's queued, unread lines as silence.
    this.lease = setInterval(() => setImmediate(() => {
      if (this.link && this.draining && performance.now() - this.lastProgress > STALL_MS) this.link.destroy();
      if (performance.now() - this.lastHeard <= this.leaseMs || this.abandoned) return;
      this.abandoned = true;
      if (!this.served) this.say(`[remote] no word from the client for ${Math.round(this.leaseMs / 1000)}s; stopping the run\n`);
      this.cancel();
      this.maybeRelease();
    }), Math.min(5000, Math.max(50, leaseMs / 4)));
  }

  send(frame: FromBox) {
    const line = encode(frame, ++this.sent);
    const bytes = Buffer.byteLength(line);
    this.ring.push({ n: this.sent, line, bytes, droppable: frame.t === "out" || frame.t === "err" });
    this.ringBytes += bytes;
    if (this.ringBytes > RING_BYTES) {
      const target = RING_BYTES * 0.75;
      let write = 0;
      for (let i = 0; i < this.ring.length; i++) {
        const entry = this.ring[i]!;
        if (entry.droppable && this.ringBytes > target) {
          this.ringBytes -= entry.bytes;
        } else {
          this.ring[write++] = entry;
        }
      }
      this.ring.length = write;
    }
    this.pump();
  }

  say(text: string) { this.send({ t: "err", data: Buffer.from(text).toString("base64") }); }

  /** Takes a new connection from a relay; it carries the run once it says hello. */
  attach(socket: net.Socket) {
    socket.on("error", () => undefined);
    socket.on("close", () => { if (this.link === socket) { this.link = null; this.draining = false; } });
    socket.on("data", lineReader((line) => {
      if (socket.destroyed) return;
      let message: ReturnType<typeof decodeToBox>;
      try { message = decodeToBox(line); } catch { socket.destroy(); return; }
      if ("frame" in message) {
        if (this.link !== socket) { socket.destroy(); return; }
        this.lastHeard = performance.now();
        if (message.n <= this.heard) return;
        if (message.n > this.heard + 1) { socket.destroy(); return; }
        this.heard = message.n;
        this.apply(message.frame);
        return;
      }
      if (message.t === "hello") {
        if (this.link && this.link !== socket) this.link.destroy();
        this.link = socket;
        this.cursor = message.seen;
        this.draining = false;
        this.lastHeard = this.lastProgress = performance.now();
        this.acknowledged(message.seen);
        socket.write(encode({ t: "ack", n: this.heard, run: this.runId }));
        this.pump();
        return;
      }
      if (this.link !== socket) { socket.destroy(); return; }
      this.lastHeard = performance.now();
      if (message.t === "ack") {
        this.acknowledged(message.n);
        this.markConfirmed();
        socket.write(encode({ t: "ack", n: this.heard, run: this.runId }));
        return;
      }
      socket.destroy();
    }));
  }

  firstRun(): Promise<RunRequest | null> {
    if (this.start || this.cancelled) return Promise.resolve(this.start);
    return new Promise((resolve) => { this.startWaiter = resolve; });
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

  /** The run is over on this side; release once the client is done or gone. */
  finished() {
    this.served = true;
    this.maybeRelease();
  }

  /** Flushes the last frames to the current link, then closes it. */
  close(): Promise<void> {
    clearInterval(this.lease);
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

  private apply(frame: ToBox) {
    switch (frame.t) {
      case "start": this.start = frame.run; this.startWaiter?.(frame.run); break;
      case "pushed": this.onPushed(frame.state, frame.ref); break;
      case "signal": this.signal(frame.name); break;
      case "stdin": this.toChild(Buffer.from(frame.data, "base64")); break;
      case "stdin-end": this.endStdin(); break;
      case "bye": this.byeSeen = true; this.cancel(); this.maybeRelease(); break;
    }
  }

  private maybeRelease() {
    if (this.served && (this.byeSeen || this.abandoned)) this.markReleased();
  }

  private acknowledged(n: number) {
    let cut = 0;
    while (cut < this.ring.length && this.ring[cut]!.n <= n) {
      this.ringBytes -= this.ring[cut]!.bytes;
      cut++;
    }
    if (cut > 0) this.ring.splice(0, cut);
  }

  /** Hands the link the ring frames after its cursor, as fast as it takes them. */
  private pump() {
    const link = this.link;
    if (!link || this.draining) return;
    let i = 0;
    for (let hi = this.ring.length; i < hi;) {
      const mid = (i + hi) >> 1;
      if (this.ring[mid]!.n <= this.cursor) i = mid + 1;
      else hi = mid;
    }
    for (; i < this.ring.length; i++) {
      const entry = this.ring[i]!;
      this.cursor = entry.n;
      if (!link.write(entry.line)) {
        this.draining = true;
        link.once("drain", () => {
          if (this.link !== link) return;
          this.draining = false;
          this.lastProgress = performance.now();
          this.pump();
        });
        return;
      }
    }
    this.lastProgress = performance.now();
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

async function setupDigest(wt: string, commands: readonly string[], inputs: readonly string[]) {
  const hash = createHash("sha256").update(commands.join("\n"));
  for (const file of await expandIncludeAsync(wt, inputs, { submodules: true })) hash.update(file).update(fs.readFileSync(path.join(wt, file)));
  return hash.digest("hex").slice(0, 24);
}

/** Setup and provision commands get the run's limit, so an install cannot take the box down either. */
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

const isInstall = (argv: readonly string[]) => /^(?:pnpm|npm|yarn)$/.test(argv[0] ?? "") && ["install", "i", "add", "remove", "rm", "update", "up"].includes(argv[1] ?? "");

/** Installs when the setup inputs changed. Under the worktree lock, so two first runs install once. */
async function setup(session: Session, run: RunRequest, wt: string, stateDir: string, runEnv: NodeJS.ProcessEnv, limit: number): Promise<number> {
  const { setup: commands, setupInputs, provision } = run.needs;
  // No terminal here: installers must not stop to ask (pnpm's "remove node_modules?").
  const env = { ...runEnv, CI: runEnv.CI ?? "true" };
  if (!isInstall(run.argv) && commands.length) {
    const code = await withLock(stateDir, async () => {
      const digestFile = path.join(stateDir, "setup");
      const digest = await setupDigest(wt, commands, setupInputs);
      const installed = fs.existsSync(path.join(wt, "node_modules")) || !fs.existsSync(path.join(wt, "package.json"));
      if (installed && fs.readFileSync(digestFile, { encoding: "utf8", flag: "a+" }).trim() === digest) return 0;
      for (const command of commands) {
        send({ t: "phase", phase: "setup", detail: command });
        const status = await runShell(session, command, wt, env, limit);
        if (status !== 0) return status;
      }
      fs.writeFileSync(digestFile, digest);
      return 0;
    });
    if (code !== 0) return code;
  }
  if (provision.length) {
    const marker = path.join(ROOT, "provisioned", `${run.repoKey}-${createHash("sha256").update(provision.join("\n")).digest("hex").slice(0, 16)}`);
    // Once per boot: a boat sandbox resumed from its snapshot can lack what a
    // provision installed (Dafny under ~/.cache), and the commands are idempotent.
    return withLock(path.join(ROOT, "provisioned"), async () => {
      const done = `boot ${bootId()}`;
      if (fs.readFileSync(marker, { encoding: "utf8", flag: "a+" }).trim() === done) return 0;
      for (const command of provision) {
        send({ t: "phase", phase: "provision", detail: command });
        const status = await runShell(session, command, wt, env, limit);
        if (status !== 0) return status;
      }
      fs.writeFileSync(marker, done);
      return 0;
    });
  }
  return 0;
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

const bootId = () => { try { return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { return ""; } };
const reservations = () => path.join(ROOT, "reservations");

function liveReservations(): Reservation[] {
  fs.mkdirSync(reservations(), { recursive: true });
  return fs.readdirSync(reservations()).flatMap((name) => {
    const file = path.join(reservations(), name);
    try {
      const reservation = JSON.parse(fs.readFileSync(file, "utf8")) as Reservation;
      if (alive(reservation.pid)) return [reservation];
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

interface ProcessInfo { readonly ppid: number; readonly pgrp: number; readonly sid: number; readonly rss: number }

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
      out.set(Number(name), { ppid: Number(fields[1]), pgrp: Number(fields[2]), sid: Number(fields[3]), rss: Number(fields[21]) * PAGE });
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
 * The shared Turbo remote cache for every turbo run on the box, not only the
 * ones vibestack's task runner wraps (`turbo run dev` directly): the machine's
 * cache credentials, when the project's turbo.json names the same cache.
 */
function turboCache(wt: string): NodeJS.ProcessEnv {
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(HOME, ".config", "vibestack", "turbo-cache.json"), "utf8")) as { apiUrl?: unknown; writeToken?: unknown };
    const declared = (JSON.parse(fs.readFileSync(path.join(wt, "turbo.json"), "utf8")) as { remoteCache?: { apiUrl?: unknown } }).remoteCache?.apiUrl;
    if (typeof cache.apiUrl === "string" && typeof cache.writeToken === "string" && declared === cache.apiUrl) return { TURBO_API: cache.apiUrl, TURBO_TOKEN: cache.writeToken };
  } catch { /* no cache configured */ }
  return {};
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
    if (awaited?.state === state) { awaited.resolve(); void git(bare, ["update-ref", "-d", ref]).catch(() => undefined); return; }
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

  if (run.needs.memoryBytes > limit) say(`[remote] ${run.script ?? run.argv[0]} asks for ${gb(run.needs.memoryBytes)} GB but this box has ${gb(capacity())} GB; running with a ${gb(limit)} GB limit\n`);
  const compileCache = process.env.NODE_COMPILE_CACHE || path.join(ROOT, "node-compile-cache");
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_COMPILE_CACHE: compileCache, ...turboCache(wt), ...systemChrome(), ...run.env, PATH, VIBESTACK_REMOTE_SIDE: "1", VIBESTACK_REMOTE_RUN: runId };
  const setupCode = await setup(session, run, wt, stateDir, env, limit);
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

  // Dev servers run as long as they are wanted; everything else has a backstop.
  const timeout = run.needs.watch ? null : setTimeout(() => { say(`[remote] timed out after ${run.needs.timeoutMs / 60_000} minutes; a longer limit is remote.commands.${run.script ?? "<script>"}.timeoutMinutes in vibestack.json\n`); session.cancel(); }, run.needs.timeoutMs);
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

  // The command is done when it exits; a background child it left holding
  // stdout gets two seconds, then the rest of the group is stopped.
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    child.on("exit", (c, s) => {
      const settle = setTimeout(() => { killGroup(pgid, "SIGTERM"); resolve([c, s]); }, 2000);
      child.on("close", () => { clearTimeout(settle); resolve([c, s]); });
    });
  });
  clearInterval(monitor);
  if (timeout) clearTimeout(timeout);
  // Whatever of the session ignored SIGTERM goes now, before its memory is released.
  for (let tries = 0; tries < 30 && members(pgid).size; tries++) await sleep(100);
  if (members(pgid).size) killGroup(pgid, "SIGKILL");
  fs.rmSync(reservationFile, { force: true });
  await syncing;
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

  const final = record(outcome, outcome === "cancelled" ? 130 : exitCode, { waitedMs, setupMs, durationMs: Date.now() - startedRun, peakBytes: peak, cgroupPeakBytes: measured.peak });
  appendRunsLog(path.join(ROOT, "runs.jsonl"), { ...final, scoped });
  runBoxMaintenance(bare);
  send({ t: "exit", record: final });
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

const runsDir = () => path.join(ROOT, "runs");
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

/** `box.ts own <runId>`: owns one run from start to release, detached from every ssh link. */
async function own(runId: string) {
  fs.mkdirSync(runsDir(), { recursive: true, mode: 0o700 });
  const session = new Session(runId, LEASE_MS);
  active = session;
  const server = net.createServer({ allowHalfOpen: true }, (socket) => session.attach(socket));
  process.on("uncaughtException", (error) => {
    session.cancel();
    send({ t: "fatal", message: error.message });
    session.finished();
  });
  if (!await listen(server, socketOf(runId))) process.exit(0);
  try {
    await serve(session);
  } catch (error) {
    session.cancel();
    send({ t: "fatal", message: (error as Error).message });
  }
  session.finished();
  await session.released;
  server.close();
  await session.close();
  fs.rmSync(socketOf(runId), { force: true });
  fs.rmSync(logOf(runId), { force: true });
  process.exit(0);
}

/**
 * `box.ts run <runId> [new]`: what each ssh link runs. Relays bytes between
 * its stdio and the run owner, starting the owner when `new` and none exists.
 */
async function relay(runId: string, fresh: boolean) {
  let socket = await connectTo(socketOf(runId));
  if (!socket && fresh) {
    fs.mkdirSync(runsDir(), { recursive: true, mode: 0o700 });
    const log = fs.openSync(logOf(runId), "a");
    const compileCache = process.env.NODE_COMPILE_CACHE || path.join(ROOT, "node-compile-cache");
    const owner = spawn(process.execPath, [import.meta.filename, "own", runId], { detached: true, cwd: HOME, env: { ...process.env, NODE_COMPILE_CACHE: compileCache }, stdio: ["ignore", "ignore", log] });
    owner.unref();
    let exited = false;
    owner.on("exit", () => { exited = true; });
    // A loaded box can take many seconds to start node; only an owner that died is a failure.
    const deadline = Date.now() + 60_000;
    let delay = 10;
    while (!socket && !exited && Date.now() < deadline) {
      await sleep(delay);
      delay = Math.min(100, Math.round(delay * 1.5));
      socket = await connectTo(socketOf(runId));
    }
    if (!socket) {
      process.stderr.write(`the run owner did not start; see ${logOf(runId)}\n`);
      process.exit(198);
    }
  }
  if (!socket) {
    process.stdout.write(encode({ t: "gone" }));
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
  const [command, runId, flag] = process.argv.slice(2);
  if (command === "status") status();
  else if ((command === "run" || command === "own") && runId && NAME.test(runId)) void (command === "own" ? own(runId) : relay(runId, flag === "new"));
  else {
    process.stderr.write("usage: box.ts status | run <runId> [new] | own <runId>\n");
    process.exit(2);
  }
}
