// The laptop side of one remote run. Resolves to the command's exit code, or
// EXIT_UNAVAILABLE after `[remote]` lines saying why no box could run it.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { agentDigest, agentFiles, AGENT_ENTRY } from "./agent.ts";
import {
  cacheDir, digest, EXIT_UNAVAILABLE, ensureDir, loadMachine, normalizeOrigin, readMarker, readProject, readState, withLocalLock, writeState,
  type MachineConfig, type Worktree,
} from "./machine.ts";
import { boxRequirements, requirementsFor, type RemoteProject, type Requirements } from "./project.ts";
import { providerFor } from "./provider.ts";
import { destination, gitSshCommand, repoUrl, shellQuote, sshControl, sshOptions, sshRun, type Box, type BoxWant, type Provider } from "./ssh.ts";
import { applyDelta, git, snapshot, type Snapshot } from "./tree.ts";
import { decodeFromBox, encode, LEASE_MS, lineReader, PING_MS, type FromBox, type RunRecord, type RunRequest, type ToBox } from "./wire.ts";

export interface Invocation {
  readonly argv: readonly string[];
  readonly script: string | null;
  readonly worktree: Worktree;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const NODE_VERSION = Number(process.versions.node.split(".")[0]) >= 26 ? process.version : "v26.13.0";
const dim = (text: string) => (process.stderr.isTTY ? `\u001b[2m${text}\u001b[0m` : text);
export const note = (text: string): void => { process.stderr.write(dim(`[remote] ${text}`) + "\n"); };
/** VIBESTACK_REMOTE_DEBUG=1 traces frames and phases with milliseconds since start. */
export const debug = process.env.VIBESTACK_REMOTE_DEBUG ? (text: string) => note(`+${Math.round(performance.now())}ms ${text}`) : () => undefined;

export function projectLayers(worktree: Worktree): RemoteProject[] {
  const marker = readMarker(worktree);
  return [marker?.project, readProject(worktree.path)].filter((layer): layer is RemoteProject => Boolean(layer));
}

/** Environment the run inherits: the project's named variables plus terminal hints. */
function runEnv(env: NodeJS.ProcessEnv, needs: Requirements): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [...needs.envNames, "FORCE_COLOR", "NO_COLOR", "TERM", "CI", "DEBUG", "NODE_OPTIONS", "VIBESTACK_NIGHTLY"]) {
    const value = env[name];
    if (value !== undefined) out[name] = value;
  }
  if (process.stdout.isTTY && out.FORCE_COLOR === undefined && out.NO_COLOR === undefined) out.FORCE_COLOR = "1";
  return out;
}

function githubToken(origin: string | null): Promise<string | null> {
  if (!origin || !/^https:\/\/github\.com\//.test(origin)) return Promise.resolve(null);
  return new Promise((resolve) => execFile("gh", ["auth", "token"], { timeout: 10_000 }, (error, stdout) => resolve(error ? null : stdout.trim() || null)));
}

// ------------------------------------------------------------- box agent

/** What a box holds, keyed by its name: a boat sandbox keeps its disk across a stop, not its address. */
interface BoxInstall { agent: string; homeFiles: string }

/** Bootstrap the box (once) and upload this agent and the machine's home files. */
async function installAgent(box: Box, machine: MachineConfig, force: boolean, files = agentFiles(), agent = agentDigest(files)) {
  const homeFiles = machine.homeFiles.filter((file) => fs.existsSync(path.join(os.homedir(), file)));
  const homeDigest = digest(homeFiles.map((file) => file + fs.readFileSync(path.join(os.homedir(), file), "utf8")).join("\0"));
  const known = readState<BoxInstall>("box", digest(box.name));
  if (!force && known?.agent === agent && known.homeFiles === homeDigest) return;
  note(`preparing box ${box.name}`);
  const bootstrap = fs.readFileSync(files.find((file) => path.basename(file) === "bootstrap.sh")!);
  const boot = await sshRun(box.ssh, shellQuote(["bash", "-s", "--", NODE_VERSION, os.homedir()]), { input: bootstrap });
  if (boot.code !== 0) throw new Error(`box bootstrap failed: ${boot.stderr.trim().split("\n").slice(-3).join(" ")}`);
  const tar = await tarFiles(files.map((file) => [file, path.basename(file)]));
  const target = `.vibestack/agent/${agent}`;
  const upload = await sshRun(box.ssh, `mkdir -p ${target} && tar -x -C ${target}`, { input: tar });
  if (upload.code !== 0) throw new Error(`agent upload failed: ${upload.stderr.trim()}`);
  if (homeFiles.length) {
    const home = await tarFiles(homeFiles.map((file) => [path.join(os.homedir(), file), file]));
    const copied = await sshRun(box.ssh, "umask 077 && tar -x -C ~", { input: home });
    if (copied.code !== 0) throw new Error(`copying home files failed: ${copied.stderr.trim()}`);
  }
  writeState("box", digest(box.name), { agent, homeFiles: homeDigest } satisfies BoxInstall);
}

/** A tar stream of [source, name-in-archive] pairs, built with the system tar. */
function tarFiles(entries: readonly (readonly [string, string])[]): Promise<Buffer> {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-"));
  for (const [source, name] of entries) {
    fs.mkdirSync(path.dirname(path.join(staging, name)), { recursive: true });
    fs.copyFileSync(source, path.join(staging, name));
  }
  return new Promise((resolve, reject) => {
    execFile("tar", ["-c", "-C", staging, "--no-xattrs", "."], { encoding: "buffer", maxBuffer: 1 << 28, env: { ...process.env, COPYFILE_DISABLE: "1" } }, (error, stdout) => {
      fs.rmSync(staging, { recursive: true, force: true });
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

// ------------------------------------------------------------- ports

const listenable = (port: number, host: string) => new Promise<number | null>((resolve) => {
  const server = net.createServer();
  server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT" ? port : null));
  server.listen(port, host, () => {
    const address = server.address();
    server.close(() => resolve(typeof address === "object" && address ? address.port : null));
  });
});

/** A port free on both 127.0.0.1 and ::1, so `localhost` cannot reach some other local server. */
async function freePort(preferred: number): Promise<number> {
  const both = async (port: number) => {
    const v4 = await listenable(port, "127.0.0.1");
    return v4 !== null && (await listenable(v4, "::1")) !== null ? v4 : null;
  };
  for (const candidate of [preferred, preferred + 1000, 0, 0, 0].filter((port) => port <= 65535)) {
    const port = await both(candidate);
    if (port !== null) return port;
  }
  throw new Error(`no free local port for box port ${preferred}`);
}

/**
 * Forwards box ports to this machine. The box side is `localhost`, so sshd reaches a server bound to ::1 or 127.0.0.1.
 * Only dev servers announce their URL: test runs start throwaway servers whose addresses are noise.
 */
class Forwards {
  private readonly open = new Map<number, number>();
  private readonly announce: boolean;
  /** Replaced when the run moves to a re-acquired box. */
  box: Box;
  constructor(box: Box, announce: boolean) { this.box = box; this.announce = announce; }
  async add(remote: number) {
    if (this.open.has(remote)) return;
    const local = await freePort(remote).catch(() => null);
    if (local === null) return note(`no free local port for box port ${remote}`);
    const spec = `localhost:${local}:localhost:${remote}`;
    if (!(await sshControl(this.box.ssh, "forward", ["-L", spec]))) return note(`could not forward port ${remote}`);
    this.open.set(remote, local);
    if (this.announce) note(`http://localhost:${local}${local === remote ? "" : ` (box port ${remote})`}`);
  }
  async remove(remote: number) {
    const local = this.open.get(remote);
    if (local === undefined) return;
    this.open.delete(remote);
    await sshControl(this.box.ssh, "cancel", ["-L", `localhost:${local}:localhost:${remote}`]);
  }
  /** A new ssh master after a reconnect: forward the same local ports again. */
  async reopen(box: Box) {
    this.box = box;
    for (const [remote, local] of [...this.open]) {
      const spec = `localhost:${local}:localhost:${remote}`;
      if (await sshControl(box.ssh, "forward", ["-L", spec])) continue;
      this.open.delete(remote);
      await this.add(remote);
    }
  }
  async closeAll() { await Promise.all([...this.open.keys()].map((port) => this.remove(port))); }
}

// ------------------------------------------------------------- run

/**
 * How a run ended. `unreachable`: no link ever reached the run, so the box
 * ran nothing for it. `lost`: the run may have started; never rerun it.
 */
type Attempt =
  /** `setUp`: the box ran setup for this run, so it is warm enough to save as a template. */
  | { kind: "done"; code: number; setUp?: boolean }
  | { kind: "no-agent" }
  | { kind: "unreachable"; detail: string }
  | { kind: "lost"; detail: string };

const gitEnv = (box: Box) => ({ GIT_SSH_COMMAND: gitSshCommand(box.ssh), GIT_TERMINAL_PROMPT: "0" });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Git errors no retry can cure: the box no longer holds what was asked for. */
const PERMANENT = /couldn't find remote ref|not our ref|no such remote ref/i;

/** Retries a transfer through an outage, every 3 s, until `deadline()`; always at least twice. */
async function retrying<T>(task: () => Promise<T>, deadline: () => number): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await task();
    } catch (error) {
      if (PERMANENT.test((error as Error).message) || (tries >= 2 && Date.now() > deadline())) throw error;
      await sleep(3000);
    }
  }
}

const pushedKey = (box: Box, worktree: Worktree) => digest(`${box.name} ${worktree.repoKey}`);

/** Pushes a state under a ref of its own, so concurrent runs never contend for a ref lock. */
async function push(box: Box, worktree: Worktree, sha: string, ref = `refs/vs/${worktree.key}/incoming/${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`): Promise<string> {
  await git(worktree.path, ["push", "-q", "--no-verify", repoUrl(box.ssh, worktree.repoKey), `+${sha}:${ref}`], { env: gitEnv(box) });
  const pushed = readState<string[]>("pushed", pushedKey(box, worktree)) ?? [];
  writeState("pushed", pushedKey(box, worktree), [...pushed.filter((known) => known !== sha).slice(-49), sha]);
  return ref;
}

/**
 * Sends the snapshot while the agent installs, so a box that already has the
 * repository rarely asks for it. One ref per worktree keeps the box's refs
 * bounded; a push that loses a race for it only means the box asks again.
 */
async function pushEarly(box: Box, worktree: Worktree, sha: string): Promise<{ box: Box; ref: string } | null> {
  if (readState<string[]>("pushed", pushedKey(box, worktree))?.includes(sha)) return null;
  return { box, ref: await push(box, worktree, sha, `refs/vs/${worktree.key}/early`) };
}

/** Contents this machine last received from a box, per path: a file still holding one was not edited here. */
type Applied = Record<string, string>;

/** Fetches a run's outputs (retrying through an outage, from whichever box holds the run) and applies them once. */
async function fetchAndApply(boxOf: () => Box, worktree: Worktree, frame: Extract<FromBox, { t: "result" }>, runId: string) {
  const local = `refs/vibestack-remote/${worktree.key}/${runId}`;
  const until = Date.now() + 180_000;
  await retrying(() => git(worktree.path, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", repoUrl(boxOf().ssh, worktree.repoKey), `+${frame.ref}:${local}`], { env: gitEnv(boxOf()) }), () => until);
  try {
    const applied = readState<Applied>("applied", worktree.key) ?? {};
    const { steps, keptContent } = await applyDelta(worktree.path, frame.base, frame.result, "keep-if-edited",
      (file, entry) => entry !== null && applied[file] === entry.blob);
    for (const step of steps) {
      if (step.kind === "write") applied[step.path] = step.entry.blob;
      else if (step.kind === "delete") delete applied[step.path];
    }
    const names = Object.keys(applied);
    for (const name of names.slice(0, Math.max(0, names.length - 20_000))) delete applied[name];
    writeState("applied", worktree.key, applied);
    writeState("delivered", worktree.key, frame.result);
    const changed = steps.filter((step) => step.kind === "write" || step.kind === "delete");
    if (changed.length) note(`${changed.length} file${changed.length === 1 ? "" : "s"} updated from the box${changed.length <= 5 ? `: ${changed.map((s) => s.path).join(", ")}` : ""}`);
    if (keptContent.size) {
      const keptRoot = path.join(worktree.gitDir, "vibestack-remote", "kept");
      const dir = path.join(keptRoot, runId);
      for (const [file, body] of keptContent) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), body);
      }
      const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
      try {
        for (const entry of fs.readdirSync(keptRoot)) {
          if (entry === runId) continue;
          const full = path.join(keptRoot, entry);
          const stat = fs.lstatSync(full, { throwIfNoEntry: false });
          if (stat && stat.mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
        }
      } catch { /* best-effort kept pruning */ }
      note(`kept your local edits to ${[...keptContent.keys()].join(", ")}; the box's versions are in ${dir}`);
    }
  } finally {
    // The snapshot may hold secret files: leave no ref that a push could publish.
    await git(worktree.path, ["update-ref", "-d", local]).catch(() => undefined);
  }
}

interface Session {
  readonly inv: Invocation;
  readonly agent: string;
  readonly box: Box;
  readonly needs: Requirements;
  readonly snap: Snapshot;
  /** The snapshot pushed before the run started, if that push succeeded. */
  readonly early: Promise<{ box: Box; ref: string } | null>;
  readonly token: string | null;
  readonly keepAlive: (box: Box) => Promise<void>;
  readonly recover: (box: Box) => Promise<Box>;
  readonly input: Input | null;
}

/** Piped stdin, read once for the whole run so a retried attempt still gets all of it. */
interface Input { readonly chunks: Buffer[]; ended: boolean; sink: ((frame: ToBox) => void) | null }

/** How one ssh link ended. */
interface LinkEnd { readonly code: number; readonly stderr: string; readonly gone: boolean; readonly sawLine: boolean }

/**
 * One run, over as many ssh links as it takes. Frames to the box are numbered
 * and kept until it acknowledges them; a new link says which box frame it saw
 * last, so nothing is lost or repeated. The run lives in its own owner on the
 * box, which outlives a dropped link and stops the run only on `bye` or when
 * this side has been silent for LEASE_MS.
 */
async function attempt({ inv, agent, box: firstBox, needs, snap, early, token, keepAlive, recover, input }: Session): Promise<Attempt> {
  const { worktree } = inv;
  const runId = `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
  let box = firstBox;
  const origin = inv.worktree.origin ? normalizeOrigin(inv.worktree.origin)?.https ?? null : null;
  const request: RunRequest = {
    agent, repoKey: worktree.repoKey, key: worktree.key, worktree: worktree.path,
    cwd: path.relative(worktree.path, inv.cwd).split(path.sep).join("/"),
    origin, originToken: token, state: snap.commit, head: snap.head, delivered: readState<string>("delivered", worktree.key) ?? null, argv: inv.argv, script: inv.script,
    env: runEnv(inv.env, needs), needs,
  };
  const forwards = new Forwards(box, needs.watch || Boolean(process.env.VIBESTACK_REMOTE_DEBUG));
  /** Written by frame handlers; read after the run ends. */
  const ending: { record: RunRecord | null; fatal: string | null; applyError: string | null; setUp: boolean } = { record: null, fatal: null, applyError: null, setUp: false };
  let lastState = snap.commit;
  let work = Promise.resolve();
  const queue = (task: () => Promise<void>) => { work = work.then(task).catch((error: unknown) => note(String((error as Error).message))); };

  let outbox: { n: number; line: string }[] = [];
  let sentN = 0;
  /** The last box frame handled. */
  let seen = 0;
  /** The box has acknowledged this run at least once. */
  let welcomed = false;
  let link: ChildProcess | null = null;
  let lastBoxLine = Date.now();
  /** The box keeps a run for LEASE_MS after the last line it heard; give up well before. */
  const budget = () => lastBoxLine + LEASE_MS - 45_000;
  let acked = 0;
  const writeLink = (line: string) => {
    if (link && !link.stdin!.destroyed && link.stdin!.writable) link.stdin!.write(line);
  };
  const toBox = (frame: ToBox) => {
    if (frame.t !== "stdin") debug(`→ ${frame.t}`);
    const line = encode(frame, ++sentN);
    outbox.push({ n: sentN, line });
    writeLink(line);
  };
  let byeSent = false;
  const bye = () => { if (!byeSent) { byeSent = true; toBox({ t: "bye" }); } };

  const onFrame = (frame: FromBox) => {
    if (frame.t !== "out" && frame.t !== "err") debug(`← ${frame.t}`);
    switch (frame.t) {
      case "out": process.stdout.write(Buffer.from(frame.data, "base64")); break;
      case "err": process.stderr.write(Buffer.from(frame.data, "base64")); break;
      case "phase":
        if (frame.phase === "setup") ending.setUp = true;
        note(frame.phase === "setup" || frame.phase === "provision" ? `${frame.phase}: ${frame.detail}` : frame.detail);
        break;
      case "need": queue(async () => {
        try {
          const sent = frame.state === snap.commit ? await early : null;
          toBox({ t: "pushed", state: frame.state, ref: sent?.box === box ? sent.ref : await retrying(() => push(box, worktree, frame.state), budget) });
        } catch (error) {
          ending.fatal = `could not send the worktree to the box: ${(error as Error).message}`;
          bye();
        }
      }); break;
      case "port": queue(() => (frame.open ? forwards.add(frame.port) : forwards.remove(frame.port))); break;
      case "synced": break;
      case "result": queue(() => fetchAndApply(() => box, worktree, frame, runId).catch((error: unknown) => {
        ending.applyError = (error as Error).message;
      })); break;
      case "exit": ending.record = frame.record; bye(); break;
      case "fatal": ending.fatal = frame.message; bye(); break;
    }
  };

  // Per outage: when it began, how many reconnects, whether the box was re-acquired.
  let outage: number | null = null;
  let reconnects = 0;
  let recovered = false;

  const connect = () => new Promise<LinkEnd>((resolve) => {
    const remote = `d=.vibestack/agent/${agent}; test -f $d/${AGENT_ENTRY} && test -x .vibestack/node/bin/node && NODE_COMPILE_CACHE="$HOME/.vibestack/node-compile-cache" exec .vibestack/node/bin/node $d/${AGENT_ENTRY} run ${runId}${welcomed ? "" : " new"} || exit 199`;
    const ssh = spawn("ssh", [...sshOptions(box.ssh), destination(box.ssh), remote], { stdio: ["pipe", "pipe", "pipe"] });
    ssh.stdin.on("error", () => undefined);
    link = ssh;
    let stderr = "", gone = false, sawLine = false, linked = false;
    let ping: NodeJS.Timeout | null = null;
    writeLink(encode({ t: "hello", seen }));
    for (const entry of outbox) writeLink(entry.line);
    ssh.stdout.on("data", lineReader((line) => {
      let message: ReturnType<typeof decodeFromBox>;
      try { message = decodeFromBox(line); } catch { process.stderr.write(line + "\n"); return; }
      sawLine = true;
      lastBoxLine = Date.now();
      if ("frame" in message) {
        if (message.n <= seen) return;
        if (message.n > seen + 1) note("some output was dropped on the box while disconnected");
        seen = message.n;
        onFrame(message.frame);
        // Acknowledge by volume too, so the box's replay buffer stays small.
        if (seen - acked >= 256) { acked = seen; writeLink(encode({ t: "ack", n: seen })); }
        return;
      }
      if (message.t === "gone") { gone = true; return; }
      if (message.t === "ack") {
        if (message.run !== runId) { gone = true; ssh.kill(); return; }
        outbox = outbox.filter((entry) => entry.n > message.n);
        if (!linked) {
          linked = true;
          acked = seen;
          writeLink(encode({ t: "ack", n: seen }));
          ping = setInterval(() => { acked = seen; writeLink(encode({ t: "ack", n: seen })); }, PING_MS);
          if (welcomed) { note("reconnected; the command kept running on the box"); queue(() => forwards.reopen(box)); }
          welcomed = true;
          outage = null;
          reconnects = 0;
          recovered = false;
        }
      }
    }));
    ssh.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    ssh.on("close", (code) => {
      if (ping) clearInterval(ping);
      if (link === ssh) link = null;
      resolve({ code: code ?? 255, stderr, gone, sawLine });
    });
  });


  // Signals: forward the first and give the box 5 s to stop the run, reconnecting
  // for up to 20 s to deliver it; a second ends this side now. Either way the box
  // stops the run by itself once its lease runs out.
  let signalled = 0;
  let interrupted = false;
  let interrupt: () => void = () => undefined;
  const whenInterrupted = new Promise<void>((resolve) => {
    interrupt = () => { interrupted = true; link?.kill(); resolve(); };
  });
  const onSignal = (name: "SIGINT" | "SIGTERM") => {
    signalled++;
    if (signalled === 1) {
      toBox({ t: "signal", name });
      setTimeout(bye, 5000).unref();
      setTimeout(interrupt, 20_000).unref();
    } else {
      bye();
      if (link) setTimeout(interrupt, 1000).unref();
      else interrupt();
    }
  };
  const sigint = () => onSignal("SIGINT"), sigterm = () => onSignal("SIGTERM");
  process.on("SIGINT", sigint);
  process.on("SIGTERM", sigterm);
  process.on("SIGHUP", sigterm);

  // Providers that stop idle boxes are told the box is busy while the run lasts.
  const heartbeat = setInterval(() => { void keepAlive(box).catch(() => undefined); }, 60_000);

  // Live sync for dev servers: local edits reach the box while it runs. Polling
  // is the floor (fseventsd drops events on a loaded Mac); fs.watch only speeds it up.
  let watcher: fs.FSWatcher | null = null;
  let poller: NodeJS.Timeout | null = null;
  let watchDebounce: NodeJS.Timeout | null = null;
  if (needs.watch) {
    let busy = false;
    let interval = 2000;
    const tick = () => {
      if (busy || !link) return;
      busy = true;
      queue(async () => {
        const started = performance.now();
        try {
          const next = await snapshot({ worktree: worktree.path, indexFile: indexFileOf(worktree) }, { include: needs.include, maxFileBytes: MAX_FILE_BYTES });
          if (next.commit === lastState) return;
          debug(`live push ${next.commit.slice(0, 8)}`);
          toBox({ t: "pushed", state: next.commit, ref: await push(box, worktree, next.commit) });
          lastState = next.commit;
        } finally {
          interval = Math.max(2000, 3 * (performance.now() - started));
          busy = false;
        }
      });
    };
    const schedule = () => { poller = setTimeout(() => { tick(); schedule(); }, interval); };
    schedule();
    try {
      watcher = fs.watch(worktree.path, { recursive: true }, (_event, file) => {
        if (!/(?:^|\/)(?:\.git|node_modules|\.turbo|\.cache)(?:\/|$)/.test(String(file ?? ""))) {
          if (watchDebounce) clearTimeout(watchDebounce);
          watchDebounce = setTimeout(() => { watchDebounce = null; tick(); }, 200);
        }
      });
    } catch { /* polling alone */ }
  }

  toBox({ t: "start", run: request });
  if (input) {
    for (const chunk of input.chunks) toBox({ t: "stdin", data: chunk.toString("base64") });
    if (input.ended) toBox({ t: "stdin-end" });
    input.sink = toBox;
  }
  let outcome: Attempt | null = null;
  while (!outcome) {
    const end = await Promise.race([connect(), whenInterrupted.then(() => null)]);
    if (ending.record || ending.fatal) break;
    // A cancelled run that never started, or whose box let it go, is done; nothing is rerun.
    if (interrupted || (signalled && (!welcomed || end?.gone))) { outcome = { kind: "done", code: 130 }; break; }
    if (!end) continue;
    const detail = end.stderr.trim().split("\n").at(-1) || `ssh exited ${end.code}`;
    if (end.gone) outcome = { kind: "lost", detail: "the box no longer has this run (it restarted, or stopped the run after a long disconnect)" };
    else if (!welcomed && end.code === 199 && !end.sawLine) outcome = { kind: "no-agent" };
    else {
      outage ??= Date.now();
      if (Date.now() > (welcomed ? budget() : outage + 20_000)) outcome = welcomed ? { kind: "lost", detail } : { kind: "unreachable", detail };
      else {
        if (reconnects === 0) note(welcomed ? `connection to the box dropped (${detail}); reconnecting` : `could not reach the box (${detail}); retrying`);
        await Promise.race([sleep(Math.min(10_000, 1000 * 2 ** reconnects++)), whenInterrupted]);
        if (!end.sawLine && !recovered && !interrupted) {
          recovered = true;
          box = await Promise.race([recover(box).catch(() => box), whenInterrupted.then(() => box)]);
          forwards.box = box;
        }
      }
    }
  }
  if (input) input.sink = null;

  watcher?.close();
  if (watchDebounce) clearTimeout(watchDebounce);
  if (poller) clearTimeout(poller);
  clearInterval(heartbeat);
  process.off("SIGINT", sigint);
  process.off("SIGTERM", sigterm);
  process.off("SIGHUP", sigterm);
  await work;
  await forwards.closeAll();
  if (outcome) return outcome;
  const { record, fatal, applyError, setUp } = ending;
  if (record) {
    appendRun(applyError ? { ...record, exitCode: record.exitCode || 1 } : record, box, worktree);
    explain(record);
    if (applyError) {
      note(`the command finished but its files could not be brought back: ${applyError}`);
      return { kind: "done", code: record.exitCode || 1 };
    }
    return { kind: "done", code: record.exitCode, setUp };
  }
  note(`box error: ${fatal}`);
  return { kind: "done", code: 1 };
}

const MAX_LOCAL_RUNS_LOG_BYTES = 5 * 1024 * 1024;
const KEEP_LOCAL_RUNS_LOG_LINES = 5000;
function appendRun(record: RunRecord, box: Box, worktree: Worktree) {
  const file = path.join(ensureDir(cacheDir()), "runs.jsonl");
  const line = JSON.stringify({ ...record, box: box.name, repo: worktree.repoKey }) + "\n";
  fs.appendFileSync(file, line);
  try {
    if (fs.statSync(file).size <= MAX_LOCAL_RUNS_LOG_BYTES) return;
    const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
    const kept = lines.slice(-KEEP_LOCAL_RUNS_LOG_LINES).join("\n") + "\n";
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, kept);
    fs.renameSync(tmp, file);
  } catch { /* best-effort rotation */ }
}

function explain(record: RunRecord) {
  if (record.outcome === "oom") {
    const command = record.script ?? record.argv.join(" ");
    const key = `remote.${record.script ? `commands.${record.script}.` : ""}memoryGb`;
    // A limit the box capped, or one near the box's size, cannot be raised: the box is the constraint.
    if (record.requestedBytes > record.limitBytes || record.limitBytes >= 0.85 * record.boxMemoryBytes) {
      note(`out of memory: the box (${gb(record.boxMemoryBytes)} GB) is too small for ${command}, which asked for ${gb(record.requestedBytes)} GB. ` +
        `Raise the boat plan for a larger box, or set a smaller ${key} in vibestack.json.`);
    } else {
      note(`out of memory: ${command} hit its ${gb(record.limitBytes)} GB limit (box has ${gb(record.boxMemoryBytes)} GB). Raise ${key} in vibestack.json.`);
    }
  }
  if (record.waitedMs > 5000) note(`waited ${(record.waitedMs / 1000).toFixed(0)}s for memory on the box`);
}

const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
export const indexFileOf = (worktree: Worktree) => path.join(worktree.gitDir, "vibestack-remote.index");

/**
 * Resolves the box this worktree runs on, sized for the project's largest
 * remote command: a worktree keeps one box, so sizing it for whichever command
 * happened to run first would leave later, larger ones without room.
 */
export async function acquireBox(worktree: Worktree): Promise<{ box: Box; provider: Provider; want: BoxWant; machine: MachineConfig }> {
  const machine = loadMachine();
  const marker = readMarker(worktree);
  const provider = providerFor(machine, marker);
  const want: BoxWant = { worktree, ...boxRequirements(projectLayers(worktree)), pinned: marker?.box ?? null };
  return { box: await provider.acquire(want), provider, want, machine };
}

const exists = (root: string, file: string) => fs.existsSync(path.join(root, file));
const readText = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };

/** Provisioning for a project that names none: Dafny for vibestack's proofs, Chromium when it uses Playwright. */
/**
 * Downloads Quint's Rust evaluator from its release, as CI does: Quint's own
 * downloader asks GitHub's API, which limits the addresses boxes share.
 */
const QUINT_EVALUATOR = `v=$(node -p "require('@informalsystems/quint/dist/src/rust/binaryManager.js').QUINT_EVALUATOR_VERSION" 2>/dev/null) || exit 0; d="$HOME/.quint/rust-evaluator-$v"; [ -x "$d/quint_evaluator" ] || { mkdir -p "$d" && curl -fsSL --retry 3 --retry-all-errors "https://github.com/quint-co/quint/releases/download/evaluator/$v/quint_evaluator-$(uname -m)-unknown-linux-gnu.tar.gz" | tar -xz -C "$d"; }`;

export function defaultProvision(root: string): string[] {
  const manifest = JSON.parse(readText(path.join(root, "package.json")) || "{}") as Record<string, Record<string, string> | undefined>;
  const usesVibestack = ["dependencies", "devDependencies"].some((field) => manifest[field]?.vibestack !== undefined);
  const lock = readText(path.join(root, "pnpm-lock.yaml"));
  return [
    ...(exists(root, "vibestack/spec.ts") ? ["node vibestack/spec.ts doctor --install-dafny"] : usesVibestack ? ["pnpm exec vibestack doctor --install-dafny"] : []),
    ...(lock.includes("playwright") ? ["pnpm exec playwright install --with-deps chromium"] : []),
    ...(lock.includes("@informalsystems/quint") ? [QUINT_EVALUATOR] : []),
  ];
}

/** Says which submodules hold changes the box will not see: it checks out their committed state. */
async function noteSubmodules(worktree: Worktree) {
  if (!exists(worktree.path, ".gitmodules")) return;
  const paths = (await git(worktree.path, ["submodule", "status"])).toString().split("\n").flatMap((line) => line.slice(1).trim().split(" ")[1] ?? []);
  if (!paths.length) return;
  // Lists a submodule whose checkout moved off the recorded commit (`+` in its status) or whose files changed.
  const changed = (await git(worktree.path, ["diff", "--name-only", "--ignore-submodules=none", "HEAD", "--", ...paths])).toString().trim();
  if (changed) note(`uncommitted changes in ${changed.split("\n").join(", ")} are not sent to the box`);
}

/** Whether this repository needs no template from this provider: it has one, or the provider keeps boxes warm itself. */
const templated = (provider: Provider, repoKey: string) => {
  const entry = loadMachine().providers[provider.name];
  return entry?.kind !== "boat" || Boolean(entry.templates?.[repoKey]);
};

/** Saves a box that ran setup as the repository's boat template, once per repository, so new worktrees start with it done. */
export function saveTemplateOnce(provider: Provider, box: Box, worktree: Worktree): Promise<string | null> {
  if (templated(provider, worktree.repoKey)) return Promise.resolve(null);
  return withLocalLock(`template-${worktree.repoKey}`, async () => (templated(provider, worktree.repoKey) ? null : provider.saveTemplate(box, worktree)));
}

/** Saves the template in a detached process: snapshotting takes minutes and the agent waits on this command's exit. */
function saveTemplateLater(worktree: Worktree) {
  const cli = path.join(import.meta.dirname, import.meta.filename.endsWith(".js") ? "cli.js" : "cli.ts");
  spawn(process.execPath, [cli, "template", "--if-missing"], { cwd: worktree.path, detached: true, stdio: "ignore" }).unref();
  note("saving a boat template in the background so new worktrees start warm");
}

export async function runRemote(inv: Invocation): Promise<number> {
  const layers = projectLayers(inv.worktree);
  const named = requirementsFor(layers, inv.script);
  const needs = layers.some((layer) => layer.provision) ? named : { ...named, provision: defaultProvision(inv.worktree.path) };
  const indexFile = indexFileOf(inv.worktree);
  // `needs.include` only: outputs are never sent, they only come back.
  const [snap, acquired] = await Promise.all([
    snapshot({ worktree: inv.worktree.path, indexFile }, { include: needs.include, maxFileBytes: MAX_FILE_BYTES }),
    acquireBox(inv.worktree).then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error: error as Error })),
    noteSubmodules(inv.worktree).catch(() => undefined),
  ]);
  debug(`snapshot ${snap.commit.slice(0, 8)}, box ${acquired.ok ? acquired.value.box.name : "none"}`);
  if (snap.skipped.length) note(`not sent (over 50 MB): ${snap.skipped.join(", ")}`);
  if (!acquired.ok) return unavailable(inv, acquired.error.message);
  let { box } = acquired.value;
  const { provider, want, machine } = acquired.value;
  // The token is only for the box's first fetch of this repository's history.
  const seededKey = digest(`${box.name} ${inv.worktree.repoKey}`);
  const seeded = Boolean(readState("seeded", seededKey));
  const files = agentFiles();
  const agent = agentDigest(files);
  // Only into a repository the box already holds: an unseeded one would take the whole history over this link.
  const early = seeded ? pushEarly(box, inv.worktree, snap.commit).catch(() => null) : Promise.resolve(null);
  void provider.keepAlive(box, want).catch(() => undefined);
  try {
    await installAgent(box, machine, false, files, agent);
  } catch (error) {
    box = await provider.recover(want, box).catch(() => box);
    try { await installAgent(box, machine, true, files, agent); } catch { return unavailable(inv, (error as Error).message); }
  }
  debug("agent ready");
  const token = seeded ? null : await githubToken(inv.worktree.origin ? normalizeOrigin(inv.worktree.origin)?.https ?? null : null);
  // stdin: piped input reaches the command; a terminal's stays here.
  const input: Input | null = process.stdin.isTTY ? null : { chunks: [], ended: false, sink: null };
  if (input) {
    process.stdin.on("data", (chunk: Buffer) => { input.chunks.push(chunk); input.sink?.({ t: "stdin", data: chunk.toString("base64") }); });
    process.stdin.once("end", () => { input.ended = true; input.sink?.({ t: "stdin-end" }); });
  }
  try {
    for (let tries = 0; tries < 2; tries++) {
      const result = await attempt({
        inv, agent, box, needs, snap, early, token, input,
        keepAlive: (current) => provider.keepAlive(current, want),
        recover: async (failed) => (box = await provider.recover(want, failed)),
      });
      if (result.kind === "done") {
        writeState("seeded", seededKey, { at: new Date().toISOString() });
        if (result.code === 0 && result.setUp && !templated(provider, inv.worktree.repoKey)) saveTemplateLater(inv.worktree);
        return result.code;
      }
      if (result.kind === "lost") {
        note(`lost the box after the command started (${result.detail}); the box stops it within ${Math.round(LEASE_MS / 60_000)} min and it is not rerun. ` +
          "Wait a minute and retry once.");
        return EXIT_UNAVAILABLE;
      }
      if (result.kind === "unreachable") return unavailable(inv, result.detail);
      await installAgent(box, machine, true, files, agent).catch((error: unknown) => note((error as Error).message));
    }
    return unavailable(inv, "the box agent did not start");
  } finally {
    // A listener on piped stdin would keep this process alive after the run.
    if (input) { process.stdin.removeAllListeners("data"); process.stdin.pause(); }
  }
}

async function unavailable(inv: Invocation, why: string): Promise<number> {
  const machine = loadMachine();
  if (machine.onUnavailable === "local") {
    note(`no box available (${why}); running locally`);
    return runLocal(inv.argv, inv.cwd);
  }
  note(`no box available: ${why}`);
  note("wait a minute and retry once; `vibestack-remote doctor` says what is wrong if it fails again");
  return EXIT_UNAVAILABLE;
}

/** The real binary for a shimmed tool: the next one on PATH after the shim's directory. */
export function realBinary(tool: string): string | null {
  const shimDir = process.env.VIBESTACK_SHIM_DIR;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir || (shimDir && path.resolve(dir) === path.resolve(shimDir))) continue;
    const candidate = path.join(dir, tool);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (shimDir && fs.realpathSync(candidate).startsWith(fs.realpathSync(shimDir))) continue;
      return candidate;
    } catch { /* not here */ }
  }
  return null;
}

export function runLocal(argv: readonly string[], cwd: string): Promise<number> {
  const binary = realBinary(argv[0]!) ?? argv[0]!;
  return new Promise((resolve) => {
    const child = spawn(binary, argv.slice(1), { cwd, stdio: "inherit", env: { ...process.env, VIBESTACK_REMOTE: "off" } });
    const relay = (signal: NodeJS.Signals) => () => child.kill(signal);
    const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => [signal, relay(signal)] as const);
    for (const [signal, handler] of handlers) process.on(signal, handler);
    const done = (code: number) => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
      resolve(code);
    };
    child.on("error", (error) => { process.stderr.write(`${error.message}\n`); done(127); });
    child.on("close", (code, signal) => done(code ?? 128 + (signal ? os.constants.signals[signal] : 0)));
  });
}
