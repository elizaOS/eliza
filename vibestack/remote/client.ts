// The laptop side of one remote run. Resolves to the command's exit code, or
// EXIT_UNAVAILABLE after `[remote]` lines saying why no box could run it.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { isAdopted, isSealed, type BoxFacts, type Sealed } from "./adopt.ts";
import { agentDigest, agentFiles, AGENT_ENTRY, bootstrapDigest } from "./agent.ts";
import { afterRun } from "./image.ts";
import {
  boxHomeFiles, cacheDir, digest, EXIT_UNAVAILABLE, ensureDir, loadMachine, normalizeOrigin, packRemote, readMarker, readProjectLayers, readState, runLocal, withLocalLock, writeState,
  type MachineConfig, type Worktree,
} from "./machine.ts";
import type { JobListing } from "./job.ts";
import { appendJsonlRotated } from "./lock.ts";
import { BOX_NODE, boxRequirements, isOutput, oomAdvice, requirementsFor, returnsToLaptop, type Requirements } from "./project.ts";
import { providerFor } from "./provider.ts";
import { destination, gitSshCommand, repoUrl, shellQuote, sshControl, sshOptions, sshRun, type Box, type BoxWant, type Provider } from "./ssh.ts";
import { applyDelta, diffTrees, git, safePath, snapshot, type Snapshot } from "./tree.ts";
import { decodeFromBox, encode, isJobKey, lineReader, PING_MS, type FromBox, type JobKey, type JobPhase, type Link, type RunRecord, type RunRequest, type ToBox } from "./wire.ts";

export interface Invocation {
  readonly argv: readonly string[];
  readonly script: string | null;
  readonly worktree: Worktree;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const dim = (text: string) => (process.stderr.isTTY ? `\u001b[2m${text}\u001b[0m` : text);
export const note = (text: string): void => { process.stderr.write(dim(`[remote] ${text}`) + "\n"); };
/** VIBESTACK_REMOTE_DEBUG=1 traces frames and phases with milliseconds since start. */
export const debug = process.env.VIBESTACK_REMOTE_DEBUG ? (text: string) => note(`+${Math.round(performance.now())}ms ${text}`) : () => undefined;

/** Environment the run inherits: the project's named variables and terminal hints from the shell, then the values the project sets itself. */
function runEnv(env: NodeJS.ProcessEnv, needs: Requirements): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [...needs.envNames, "FORCE_COLOR", "NO_COLOR", "TERM", "CI", "DEBUG", "NODE_OPTIONS", "VIBESTACK_NIGHTLY"]) {
    const value = env[name];
    if (value !== undefined) out[name] = value;
  }
  if (process.stdout.isTTY && out.FORCE_COLOR === undefined && out.NO_COLOR === undefined) out.FORCE_COLOR = "1";
  return { ...out, ...needs.envValues };
}

function githubToken(origin: string | null): Promise<string | null> {
  if (!origin || !/^https:\/\/github\.com\//.test(origin)) return Promise.resolve(null);
  return new Promise((resolve) => execFile("gh", ["auth", "token"], { timeout: 10_000 }, (error, stdout) => resolve(error ? null : stdout.trim() || null)));
}

/** The repository's origin as https, for the box to fetch from and for keys. */
const originOf = (worktree: Worktree) => (worktree.origin ? normalizeOrigin(worktree.origin)?.https ?? null : null);

// ------------------------------------------------------------- box agent

/** What a box holds, keyed by its name: a boat sandbox keeps its disk across a stop, not its address. */
interface BoxInstall { bootstrap?: string; agent: string; homeFiles: string }

const agentCommand = (agent: string, args: readonly string[]) => `.vibestack/node/bin/node .vibestack/agent/${agent}/${AGENT_ENTRY} ${shellQuote(args)}`;

/** The worktree a box of this provider keeps when it turns out to be a copy of an image; null where no box is one. */
const keptBy = (provider: Provider, worktree: Worktree) => (provider.images ? worktree.key : null);

/**
 * Bootstrap the box (once) and upload this agent and the machine's home files. One command at a time
 * prepares a box: two bootstraps at once would both move its Node aside, taking it from a run that uses it.
 * With `keep`, a box that woke as a copy of the repository's image then drops what was the saved box's
 * alone, before anything runs on it.
 */
async function installAgent(box: Box, machine: MachineConfig, force: boolean, keep: string | null, files = agentFiles(), agent = agentDigest(files)) {
  const homeFiles = boxHomeFiles(machine);
  const homeDigest = digest(homeFiles.map(([file, bytes]) => file + bytes.toString("utf8")).join("\0"));
  const bootDigest = digest(`${bootstrapDigest(files)}\0${BOX_NODE}`);
  const due = () => {
    const known = readState<BoxInstall>("box", digest(box.name));
    const bootstrap = force || (known?.bootstrap !== undefined ? known.bootstrap !== bootDigest : known?.agent !== agent);
    const upload = force || known?.agent !== agent;
    const home = force || known?.homeFiles !== homeDigest;
    return bootstrap || upload || home ? { bootstrap, upload, home } : null;
  };
  if (!due()) return;
  await withLocalLock(`box-${digest(box.name)}`, async () => {
    const needs = due();
    if (!needs) return;
    note(`preparing box ${box.name}`);
    if (needs.bootstrap) {
      const bootstrap = fs.readFileSync(files.find((file) => path.basename(file) === "bootstrap.sh")!);
      const boot = await sshRun(box.ssh, shellQuote(["bash", "-s", "--", `v${BOX_NODE}`, os.homedir()]), { input: bootstrap });
      if (boot.code !== 0) throw new Error(`box bootstrap failed: ${boot.stderr.trim().split("\n").slice(-3).join(" ")}`);
      const bootMessages = boot.stderr.replaceAll("\u001b[2m", "").replaceAll("\u001b[0m", "");
      for (const message of bootMessages.matchAll(/^\[remote\] (box: .*)$/gm)) note(message[1]!);
    }
    const uploads: Promise<void>[] = [];
    if (needs.upload) {
      uploads.push((async () => {
        const tar = await tarFiles(files.map((file) => [file, path.basename(file)]));
        const target = `.vibestack/agent/${agent}`;
        const upload = await sshRun(box.ssh, `mkdir -p ${target} && tar -xz -C ${target}`, { input: tar });
        if (upload.code !== 0) throw new Error(`agent upload failed: ${upload.stderr.trim()}`);
      })());
    }
    if (needs.home && homeFiles.length) {
      uploads.push((async () => {
        const home = await tarFiles(homeFiles.map(([file, bytes]) => [bytes, file]));
        const copied = await sshRun(box.ssh, "umask 077 && tar -xz -C ~", { input: home });
        if (copied.code !== 0) throw new Error(`copying home files failed: ${copied.stderr.trim()}`);
      })());
    }
    await Promise.all(uploads);
    if (keep !== null) {
      const adopted = await sshRun(box.ssh, agentCommand(agent, ["adopt", box.name, keep]), { timeoutMs: 10 * 60_000 });
      const found: unknown = adopted.code === 0 ? JSON.parse(adopted.stdout.toString()) : null;
      if (!isAdopted(found)) throw new Error(`the box could not adopt its image: ${adopted.stderr.trim().split("\n").at(-1) || `exit ${adopted.code}`}`);
      if (found.from !== null) note(`box ${box.name} started as a copy of ${found.from}: kept its depot, repositories and tools, removed ${found.removed.length} worktree${found.removed.length === 1 ? "" : "s"} and its runs`);
    }
    writeState("box", digest(box.name), { bootstrap: bootDigest, agent, homeFiles: homeDigest } satisfies BoxInstall);
  });
}

/** A gzipped tar stream of [source file or contents, name-in-archive] pairs, built with the system tar. */
function tarFiles(entries: readonly (readonly [string | Buffer, string])[]): Promise<Buffer> {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-"));
  const resolvedStaging = path.resolve(staging);
  try {
    for (const [source, rawName] of entries) {
      const name = rawName.replaceAll("\\", "/");
      if (!safePath(name)) throw new Error(`refusing to pack unsafe path ${JSON.stringify(rawName)}`);
      const dest = path.resolve(resolvedStaging, name);
      if (!dest.startsWith(resolvedStaging + path.sep)) throw new Error(`refusing to pack path outside staging: ${JSON.stringify(rawName)}`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (typeof source === "string") fs.copyFileSync(source, dest);
      else fs.writeFileSync(dest, source, { mode: 0o600 });
    }
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    execFile("tar", ["-cz", "-C", staging, "--no-xattrs", "."], { encoding: "buffer", maxBuffer: 1 << 28, env: { ...process.env, COPYFILE_DISABLE: "1" } }, (error, stdout) => {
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

type Gone = Extract<Link, { t: "gone" }>;

/**
 * How a run ended for this client. `unreachable`: no link ever reached the
 * job, so the box ran nothing for it. `down`: the box answered, but is
 * shutting down and ran nothing for it. `left`: this client left the job,
 * which goes on or still waits for this worktree's files; the same command
 * again picks it up. `gone`: the box no longer has the job.
 */
type Attempt =
  /** `facts`: what the box held when the command ended. */
  | { kind: "done"; code: number; facts?: BoxFacts }
  | { kind: "no-agent" }
  | { kind: "unreachable"; detail: string }
  | { kind: "down"; detail: string }
  | { kind: "left"; message: string }
  | { kind: "gone"; gone: Gone };

const gitEnv = (box: Box) => ({ GIT_SSH_COMMAND: gitSshCommand(box.ssh), GIT_TERMINAL_PROMPT: "0" });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Git errors no retry can cure: the box no longer holds what was asked for. */
const PERMANENT = /couldn't find remote ref|not our ref|no such remote ref/i;

/** How long a transfer is retried while the box answers; an outage does not count. */
const TRANSFER_MS = 180_000;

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
 * Only what this machine knows the box holds is left out, and a push past
 * the history limit waits for the box to ask, which measures it exactly.
 */
async function pushEarly(box: Box, worktree: Worktree, sha: string, upstream: string | null): Promise<{ box: Box; ref: string } | null> {
  const pushed = readState<string[]>("pushed", pushedKey(box, worktree)) ?? [];
  if (pushed.includes(sha) || refusesUpload(await uploadBytes(worktree, sha, [...pushed, ...(upstream ? [upstream] : [])]), process.env)) return null;
  return { box, ref: await push(box, worktree, sha, `refs/vs/${worktree.key}/early`) };
}

/** The most history this machine uploads unasked. */
const HISTORY_BYTES = 50 * 1024 * 1024;

/** Pure. Whether an upload of `bytes` of history the box lacks is refused: past the limit, and not when the user asked for it. */
// eslint-disable-next-line no-control-regex
export function remoteJobText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function remoteJobSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const remoteJobValueIdFields = new Set(["key", "script", "name", "command"])
const remoteJobValueSourceFields = new Set([])
export function remoteJobValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (remoteJobValueIdFields.has(field)) return remoteJobText(value)
    if (remoteJobValueSourceFields.has(field)) return remoteJobSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(remoteJobValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = remoteJobText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (remoteJobValueIdFields.has(field) || remoteJobValueSourceFields.has(field)) ? field : clean
      const cleaned = remoteJobValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function remoteJobName(value: unknown): string {
  return typeof value === "string" ? remoteJobText(value) : ""
}

export const refusesUpload = (bytes: number, env: NodeJS.ProcessEnv): boolean =>
  bytes > HISTORY_BYTES && !/^(?:1|true|yes)$/.test(remoteJobText(env.VSR_UPLOAD_HISTORY ?? ""));

/** What a push of `sha` takes on disk beyond the commits of `held` this clone has: the history a box holding `held` lacks. */
async function uploadBytes(worktree: Worktree, sha: string, held: readonly string[]): Promise<number> {
  const types = held.length ? (await git(worktree.path, ["cat-file", "--batch-check=%(objecttype)"], { input: held.join("\n") + "\n" })).toString().split("\n") : [];
  const known = held.filter((_, i) => types[i] === "commit");
  return Number((await git(worktree.path, ["rev-list", "--objects", "--disk-usage", "--stdin"], { input: [sha, ...(known.length ? ["--not", ...known] : [])].join("\n") + "\n" })).toString().trim());
}

/**
 * Why `sha` is not pushed to a box, or null when it may be: the history the box lacks is past the limit, as
 * for a box that could not fetch origin, or one made from an old image whose origin it cannot reach.
 */
async function historyRefusal(box: Box, worktree: Worktree, sha: string): Promise<string | null> {
  const theirs = (await git(worktree.path, ["ls-remote", repoUrl(box.ssh, worktree.repoKey)], { env: gitEnv(box) })).toString().split("\n").flatMap((line) => line.split("\t")[0] || []);
  const bytes = await uploadBytes(worktree, sha, theirs);
  if (!refusesUpload(bytes, process.env)) return null;
  const mb = (n: number) => `${(n / 1024 ** 2).toFixed(0)} MB`;
  // The snapshot's own files (untracked ones above all) count too: say which part is which, since the remedies differ.
  const history = await uploadBytes(worktree, `${sha}^`, theirs).catch(() => bytes);
  const files = bytes - history;
  const origin = originOf(worktree);
  const why = [
    files > HISTORY_BYTES / 2 ? `${mb(files)} of this worktree's untracked files${(await largestUntracked(worktree, sha)).map((dir) => `, most under ${dir}/`).join("")}: ignore build outputs in .gitignore` : null,
    history > HISTORY_BYTES / 2 ? `${mb(history)} of history the box lacks${origin ? `, which the box fetches from ${origin} itself when it can (\`gh auth login\` on this machine gives it a token for GitHub)` : ", and this repository has no origin the box could fetch it from"}` : null,
  ].filter(Boolean).join("; ");
  return `not uploading ${mb(bytes)} to the box, and nothing has run: ${why}. VSR_UPLOAD_HISTORY=1 before the command uploads it over this link instead.`;
}

/** The top-level directory holding most of what the snapshot `sha` adds to its parent, by bytes; none when it is spread out. */
async function largestUntracked(worktree: Worktree, sha: string): Promise<string[]> {
  const added = (await git(worktree.path, ["diff-tree", "-r", "-z", "--no-renames", "--diff-filter=A", `${sha}^`, sha])).toString().split("\0");
  const entries: { blob: string; dir: string }[] = [];
  for (let i = 0; i + 1 < added.length; i += 2) entries.push({ blob: added[i]!.split(" ")[3]!, dir: added[i + 1]!.split("/")[0]! });
  if (!entries.length) return [];
  const sizes = (await git(worktree.path, ["cat-file", "--batch-check=%(objectsize)"], { input: entries.map((e) => e.blob).join("\n") + "\n" })).toString().split("\n");
  const byDir = new Map<string, number>();
  entries.forEach((e, i) => byDir.set(e.dir, (byDir.get(e.dir) ?? 0) + Number(sizes[i] ?? 0)));
  const [dir, size] = [...byDir].sort((a, b) => b[1] - a[1])[0]!;
  return size * 2 > [...byDir.values()].reduce((sum, n) => sum + n, 0) ? [dir] : [];
}

/** Contents this machine last received from a box, per path: a file still holding one was not edited here. */
type Applied = Record<string, string>;
/** The most paths each record of what came from a box keeps, oldest dropped first. */
const APPLIED_PATHS = 20_000;

/**
 * Whether a result's `base` stands for the files this client sent (`tree`): the same files, plus only
 * outputs of earlier runs that came back here, which the laptop holds though it never sends them. The box
 * builds that base with the same predicates (isOutput, returnsToLaptop). A result on any other base would
 * land the difference between two laptop states as if a command had written it.
 */
async function basedOn(worktree: Worktree, base: string, tree: string, needs: Sent["needs"]): Promise<boolean> {
  const added = await diffTrees(worktree.path, tree, base);
  return added.every((file) => file.base === null && isOutput(needs, file.path) && returnsToLaptop(needs, file.path));
}

/** What a run's result is applied to: the tree this client last sent the box, and the project's output globs. */
interface Sent { readonly tree: string; readonly needs: Pick<Requirements, "outputs" | "lazyOutputs"> }

/** What the box offers this worktree: the commits `base` and `result` under `ref`, whose difference is the files to bring. */
type Offer = Pick<Extract<FromBox, { t: "result" }>, "base" | "result" | "ref">;

/**
 * Fetches a run's outputs (retrying through an outage, from whichever box holds the run) and applies them
 * once. `sent`: the offer is a run's result, which the box from then on takes this worktree to hold; null for
 * `vsr pull`, whose base is empty and which delivers nothing. A result the box made on other files than this
 * client sent is not applied at all: nothing here changes, and the box keeps the outputs for the next run.
 * Resolves with whether it was applied.
 */
/**
 * Commits this machine holds that the box holds too: the snapshots it pushed there, what it was last delivered, and
 * HEAD. A fetch offers only their history, so a repository whose other worktrees hold many commits the box never saw
 * still agrees with the box in one round, instead of giving up and fetching nearly all of history.
 */
async function sharedTips(box: Box, worktree: Worktree): Promise<string[]> {
  const known = [...(readState<string[]>("pushed", pushedKey(box, worktree)) ?? []).slice(-8), readState<string>("delivered", worktree.key), "HEAD"];
  const held = await Promise.all(known.map(async (tip) => tip && (await git(worktree.path, ["rev-parse", "--verify", "-q", `${tip}^{commit}`]).then((out) => out.toString().trim(), () => ""))));
  return [...new Set(held.filter((sha): sha is string => Boolean(sha)))].map((sha) => `--negotiation-tip=${sha}`);
}

async function fetchAndApply(boxOf: () => Box, worktree: Worktree, frame: Offer, runId: string, sent: Sent | null): Promise<boolean> {
  const local = `refs/vibestack-remote/${worktree.key}/${runId}`;
  const until = Date.now() + 180_000;
  const tips = await sharedTips(boxOf(), worktree);
  await retrying(() => git(worktree.path, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", ...tips, repoUrl(boxOf().ssh, worktree.repoKey), `+${frame.ref}:${local}`], { env: gitEnv(boxOf()) }), () => until);
  try {
    if (sent && !(await basedOn(worktree, frame.base, sent.tree, sent.needs))) return false;
    // What runs brought and what pulls brought are kept apart, so thousands of pulled traces never push out a record of a run's.
    const records = { applied: readState<Applied>("applied", worktree.key) ?? {}, pulled: readState<Applied>("pulled", worktree.key) ?? {} };
    const [mine, other] = sent ? [records.applied, records.pulled] : [records.pulled, records.applied];
    const { steps, keptContent } = await applyDelta(worktree.path, frame.base, frame.result, "keep-if-edited",
      (file, entry) => entry !== null && (mine[file] ?? other[file]) === entry.blob);
    for (const step of steps) {
      if (step.kind !== "write" && step.kind !== "delete") continue;
      delete other[step.path];
      if (step.kind === "write") mine[step.path] = step.entry.blob;
      else delete mine[step.path];
    }
    for (const [kind, record] of Object.entries(records)) {
      const names = Object.keys(record);
      for (const name of names.slice(0, Math.max(0, names.length - APPLIED_PATHS))) delete record[name];
      writeState(kind, worktree.key, record);
    }
    if (sent) writeState("delivered", worktree.key, frame.result);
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
      const kept = [...keptContent.keys()];
      note(`kept your local edits to ${kept.slice(0, 5).join(", ")}${kept.length > 5 ? ` and ${kept.length - 5} more` : ""}; the box's versions are in ${dir}`);
    }
    return true;
  } finally {
    // The snapshot may hold secret files: leave no ref that a push could publish.
    await git(worktree.path, ["update-ref", "-d", local]).catch(() => undefined);
  }
}

/**
 * Live sync for dev servers: hands `onSnapshot` the worktree's files again and
 * again while `linked()`, through `queue`, until the returned function is
 * called. Polling is the floor (fseventsd drops events on a loaded Mac);
 * fs.watch only speeds it up.
 */
function liveSync(worktree: Worktree, include: readonly string[], linked: () => boolean, queue: (task: () => Promise<void>) => void, onSnapshot: (next: Snapshot) => Promise<boolean>): () => void {
  let busy = false;
  let interval = 2000;
  let poller: NodeJS.Timeout | null = null;
  let debounce: NodeJS.Timeout | null = null;
  let watcher: fs.FSWatcher | null = null;
  const tick = () => {
    if (busy || !linked()) return;
    busy = true;
    queue(async () => {
      const started = performance.now();
      let changed = false;
      try {
        changed = await onSnapshot(await snapshot({ worktree: worktree.path, indexFile: indexFileOf(worktree) }, { include, maxFileBytes: MAX_FILE_BYTES }));
      } finally {
        const floor = Math.max(2000, 3 * (performance.now() - started));
        interval = changed || !watcher ? floor : Math.min(15_000, Math.max(floor, Math.round(interval * 1.5)));
        busy = false;
      }
    });
  };
  const schedule = () => { poller = setTimeout(() => { tick(); schedule(); }, interval); };
  schedule();
  try {
    watcher = fs.watch(worktree.path, { recursive: true }, (_event, file) => {
      if (/(?:^|\/)(?:\.git|node_modules|\.turbo|\.cache)(?:\/|$)/.test(String(file ?? ""))) return;
      interval = 2000;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => { debounce = null; tick(); }, 200);
    });
  } catch { /* polling alone */ }
  return () => {
    watcher?.close();
    if (debounce) clearTimeout(debounce);
    if (poller) clearTimeout(poller);
  };
}

interface Session {
  readonly worktree: Worktree;
  readonly agent: string;
  readonly box: Box;
  readonly needs: Requirements;
  /** The command, for the lines this side prints. */
  readonly argv: readonly string[];
  /** A new run (which joins the job with its key if the box has one), or a job on the box to attach to. */
  readonly target:
    | { readonly start: RunRequest; readonly early: Promise<{ box: Box; ref: string } | null> }
    | { readonly attach: string; readonly tail: number | undefined };
  /** The worktree's files as this client sees them: what it sends a new run, and what any result must be based on. */
  readonly snap: Snapshot;
  readonly keepAlive: (box: Box) => Promise<void>;
  readonly recover: (box: Box) => Promise<Box>;
  readonly input: Input | null;
}

/** Piped stdin, read once for the whole run so a retried attempt still gets all of it; discarded once the box accepts the run. */
interface Input { readonly chunks: Buffer[]; bufferedBytes: number; overflowed: boolean; accepted: boolean; ended: boolean; sink: ((frame: ToBox) => void) | null }
const MAX_PRE_WELCOME_STDIN_BYTES = 8 * 1024 * 1024;
const STDIN_OVERFLOW = "piped stdin exceeded 8 MiB before the box agent started; retry after the agent is installed";

/** How one ssh link ended: `gone`, `left` and `down` are the box's own last word on it. */
interface LinkEnd { readonly code: number; readonly stderr: string; readonly gone: Gone | null; readonly left: number | null; readonly down: string | null; readonly sawLine: boolean }

/** Hands piped stdin to the box: what was read before the run started, then each chunk as it comes. */
function feedInput(input: Input, toBox: (frame: ToBox) => void) {
  for (const chunk of input.chunks) toBox({ t: "stdin", data: chunk.toString("base64") });
  if (input.ended) toBox({ t: "stdin-end" });
  input.sink = toBox;
  if (!input.ended) process.stdin.resume();
}

/** The box has the input sent so far: a retried attempt need not send it again. */
function accepted(input: Input) {
  input.accepted = true;
  input.chunks.length = 0;
  input.bufferedBytes = 0;
}

/** Brings a run's result back, and says why when it did not. */
async function bringBack(boxOf: () => Box, worktree: Worktree, frame: Offer, runId: string, sent: Sent, label: string) {
  try {
    if (await fetchAndApply(boxOf, worktree, frame, runId, sent)) return;
    note(`the files \`${label}\` wrote are not brought back: the box ran it on other files than this worktree has. Nothing here was changed; the next run brings what it generated`);
  } catch (error) {
    note(`the files \`${label}\` wrote could not be brought back (${(error as Error).message.split("\n")[0]}); the next run brings them`);
  }
}

/** How much of a job's earlier output a command that joins it shows; `vibestack-remote attach` shows all of it. */
const JOIN_TAIL = 400;
/** How long a client keeps reconnecting to a run that keeps its box on before it leaves the run, which goes on, to a later command. */
const GIVE_UP_MS = 30 * 60_000;

const ago = (since: number, now = Date.now()) => `${Math.max(0, Math.round((now - since) / 60_000))}m`;
/** Time this machine was awake: it stands still while the laptop sleeps, so an outage is never counted through a sleep. */
const awake = () => performance.now();
/** Failed reconnects since this machine last woke, at least, before a client gives up: Wi-Fi takes a while to come back. */
const GIVE_UP_TRIES = 6;

/** How long the box has been out of reach, in awake time, and how often it failed since this machine last woke. */
export class Outage {
  began: number | null = null;
  private tries = 0;
  private clocks = { wall: Date.now(), awake: awake() };

  failed() {
    const slept = Date.now() - this.clocks.wall - (awake() - this.clocks.awake) > 60_000;
    this.clocks = { wall: Date.now(), awake: awake() };
    this.tries = slept ? 1 : this.tries + 1;
    this.began ??= awake();
  }

  over() { this.began = null; this.tries = 0; }
  lasted(ms: number) { return this.began !== null && awake() > this.began + ms; }
  hopeless() { return this.lasted(GIVE_UP_MS) && this.tries >= GIVE_UP_TRIES; }
  get length() { return ago(this.began ?? awake(), awake()); }
}

const OUTBOX_HIGH_WATER = 8 * 1024 * 1024;
const OUTBOX_LOW_WATER = 4 * 1024 * 1024;

function createOutbox(getLink: () => ChildProcess | null, input: Input | null) {
  let entries: { n: number; line: string; bytes: number }[] = [];
  let outboxBytes = 0;
  let linkPaused = false;
  let stdinBackpressured = false;
  let sentN = 0;
  const updateStdinFlow = () => {
    if (!input || input.ended) return;
    const congested = linkPaused || outboxBytes >= OUTBOX_HIGH_WATER;
    if (congested && !stdinBackpressured) {
      stdinBackpressured = true;
      process.stdin.pause();
    } else if (!linkPaused && outboxBytes <= OUTBOX_LOW_WATER && stdinBackpressured) {
      stdinBackpressured = false;
      process.stdin.resume();
    }
  };
  const writeLink = (line: string) => {
    const activeLink = getLink();
    if (!activeLink || activeLink.stdin!.destroyed || !activeLink.stdin!.writable) return;
    if (!activeLink.stdin!.write(line) && !linkPaused) {
      linkPaused = true;
      updateStdinFlow();
      activeLink.stdin!.once("drain", () => {
        if (getLink() !== activeLink) return;
        linkPaused = false;
        updateStdinFlow();
      });
    }
  };
  return {
    writeLink,
    toBox(frame: ToBox) {
      if (frame.t !== "stdin") debug(`→ ${frame.t}`);
      const line = encode(frame, ++sentN);
      const bytes = Buffer.byteLength(line);
      entries.push({ n: sentN, line, bytes });
      outboxBytes += bytes;
      writeLink(line);
      updateStdinFlow();
    },
    ack(n: number) {
      entries = entries.filter((entry) => entry.n > n);
      outboxBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
      updateStdinFlow();
    },
    replay() { for (const entry of entries) writeLink(entry.line); },
    linkClosed() { linkPaused = false; },
  };
}

/**
 * One run, over as many ssh links as it takes. Frames to the box are numbered
 * and kept until it acknowledges them; a new link says which box frame it saw
 * last, so nothing is lost or repeated. The run is a job on the box that
 * outlives every link and this client: this side reconnects through any
 * outage, and leaves the job only on a signal or once it has the result.
 */
async function attempt({ worktree, agent, box: firstBox, needs, argv, target, snap, keepAlive, recover, input }: Session): Promise<Attempt> {
  const start = "start" in target ? target : null;
  const tail = "attach" in target ? target.tail : JOIN_TAIL;
  const client = randomBytes(8).toString("hex");
  let runId = "attach" in target ? target.attach : `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
  const label = argv.join(" ");
  let box = firstBox;
  const forwards = new Forwards(box, needs.watch || Boolean(process.env.VIBESTACK_REMOTE_DEBUG));
  /** Written by frame handlers; read after the run ends. */
  const ending: { record: RunRecord | null; fatal: string | null; unsent: string | null; refused: string | null } = { record: null, fatal: null, unsent: null, refused: null };
  const over = () => Boolean(ending.record || ending.fatal);
  /** The box said its own renewals fail: only this client's heartbeat keeps it on. */
  let onlyHeartbeat = false;
  let lastTree = snap.tree;
  let work = Promise.resolve();
  const queue = (task: () => Promise<void>) => { work = work.then(task).catch((error: unknown) => note(String((error as Error).message))); };

  let seen = 0;
  /** The box has acknowledged this run at least once. */
  let welcomed = false;
  /** The phase of the job this client joined when it joined it; null for its own. */
  let attached: JobPhase | null = null;
  /** The box left out older output of the job this client joined. */
  let trimmed = false;
  let link: ChildProcess | null = null;
  let acked = 0;
  const sender = createOutbox(() => link, input);
  const { writeLink, toBox } = sender;
  let byeSent = false;
  const bye = () => { if (!byeSent) { byeSent = true; toBox({ t: "bye" }); } };
  let leaving: "cancel" | "detach" | null = null;
  let interrupted = false;
  let interrupt: () => void = () => undefined;
  const whenInterrupted = new Promise<void>((resolve) => {
    interrupt = () => { interrupted = true; link?.kill(); resolve(); };
  });
  // Per outage: how long and how many reconnects, when it was last reported and the box last re-acquired.
  const outage = new Outage();
  let reconnects = 0;
  let toldAt = 0;
  let recoveredAt = 0;

  const onFrame = (frame: FromBox) => {
    if (frame.t !== "out" && frame.t !== "err") debug(`← ${frame.t}`);
    switch (frame.t) {
      case "out": process.stdout.write(Buffer.from(frame.data, "base64")); break;
      case "err": process.stderr.write(Buffer.from(frame.data, "base64")); break;
      case "phase":
        note(frame.phase === "setup" || frame.phase === "provision" || frame.phase === "start" ? `${frame.phase}: ${frame.detail}` : frame.detail);
        break;
      // A job that was past this when joined replays its old request; the box holds that state.
      case "ask-token": if (attached && attached !== "preparing") break; queue(async () => toBox({ t: "token", token: await githubToken(originOf(worktree)) })); break;
      case "need": if (attached && attached !== "preparing") break; queue(async () => {
        try {
          const sent = start && frame.state === snap.commit ? await start.early : null;
          // Nothing of the user's has run and nothing will: the job is dropped, not left waiting for these files.
          ending.refused = sent ? null : await historyRefusal(box, worktree, frame.state);
          if (ending.refused) {
            bye();
            setTimeout(interrupt, 5000).unref();
            return;
          }
          // The time to send it counts from the box's request, and only while the box answers: an outage is waited out.
          let until = Date.now() + TRANSFER_MS;
          const deadline = () => {
            if (outage.began !== null) until = Date.now() + TRANSFER_MS;
            return leaving || interrupted ? 0 : until;
          };
          toBox({ t: "pushed", state: frame.state, ref: sent?.box === box ? sent.ref : await retrying(() => push(box, worktree, frame.state), deadline) });
        } catch (error) {
          // The job waits on the box for these files; nothing of the user's has run. Leave it for the next start.
          ending.unsent = (error as Error).message.split("\n")[0]!;
          toBox({ t: "detach" });
          if (link) setTimeout(interrupt, 3000).unref();
          else interrupt();
        }
      }); break;
      case "port": queue(() => (frame.open ? forwards.add(frame.port) : forwards.remove(frame.port))); break;
      case "synced": break;
      case "stay-on":
        onlyHeartbeat = frame.by === "laptop";
        note(onlyHeartbeat ? `the box cannot keep itself on (${frame.why}); it stays on only while a client is connected` : "the box keeps itself on again");
        break;
      case "result": queue(() => bringBack(() => box, worktree, frame, runId, { tree: lastTree, needs }, label)); break;
      // The box keeps the job until this side has its files: bye only after the fetch queued before it.
      case "exit": ending.record = frame.record; queue(() => { bye(); return Promise.resolve(); }); break;
      case "fatal": ending.fatal = frame.message; bye(); break;
    }
  };

  const connect = () => new Promise<LinkEnd>((resolve) => {
    const fresh = start && !welcomed ? ` new ${start.start.job}` : "";
    const remote = `d=.vibestack/agent/${agent}; test -f $d/${AGENT_ENTRY} && test -x .vibestack/node/bin/node && NODE_COMPILE_CACHE="$HOME/.vibestack/node-compile-cache" exec .vibestack/node/bin/node $d/${AGENT_ENTRY} run ${runId}${fresh} || exit 199`;
    const ssh = spawn("ssh", [...sshOptions(box.ssh), destination(box.ssh), remote], { stdio: ["pipe", "pipe", "pipe"] });
    ssh.stdin.on("error", () => undefined);
    link = ssh;
    let stderr = "", sawLine = false, linked = false;
    let gone: Gone | null = null, left: number | null = null, down: string | null = null;
    let ping: NodeJS.Timeout | null = null;
    writeLink(encode(tail !== undefined && !welcomed ? { t: "hello", seen, client, tail } : { t: "hello", seen, client }));
    sender.replay();
    ssh.stdout.on("data", lineReader((line) => {
      let message: ReturnType<typeof decodeFromBox>;
      try { message = decodeFromBox(line); } catch { process.stderr.write(line + "\n"); return; }
      sawLine = true;
      if ("frame" in message) {
        if (message.n <= seen) return;
        if (message.n > seen + 1 && !trimmed) note("some output was dropped on the box while disconnected");
        seen = message.n;
        onFrame(message.frame);
        // Told at once, so the box knows the exit was taken though this link or its bye may not last.
        if (message.frame.t === "exit") { acked = seen; writeLink(encode({ t: "ack", n: seen })); }
        // Acknowledge by volume too, so the box's link buffer stays small.
        if (seen - acked >= 256) { acked = seen; writeLink(encode({ t: "ack", n: seen })); }
        return;
      }
      switch (message.t) {
        case "hello": return;
        case "gone": gone = message; return;
        case "left": left = message.followers; return;
        case "down": down = message.detail; return;
        case "attached": {
          const shown = message.trimmed ? `; showing the last ${tail} lines of its output, \`vsr attach ${message.run}\` shows all of it` : "";
          if (!attached) note(`attached to run ${message.run} (${message.phase}, started ${ago(message.startedAt)} ago)${shown}`);
          attached ??= message.phase;
          trimmed ||= message.trimmed;
          runId = message.run;
          return;
        }
        case "ack":
          // A fresh start runs as the job the box already has for its key, whichever of two starts the owner heard first.
          if (start && !welcomed && message.run !== undefined && message.run !== runId) {
            runId = message.run;
            attached ??= "preparing";
          }
          if (message.run !== runId) { gone = { t: "gone", why: "unknown" }; ssh.kill(); return; }
          sender.ack(message.n);
          if (linked) return;
          linked = true;
          acked = seen;
          writeLink(encode({ t: "ack", n: seen }));
          ping = setInterval(() => { acked = seen; writeLink(encode({ t: "ack", n: seen })); }, PING_MS);
          if (welcomed) { note("reconnected; the command kept running on the box"); queue(() => forwards.reopen(box)); }
          else if (input) accepted(input);
          welcomed = true;
          outage.over();
          reconnects = 0;
          return;
      }
    }, { onOverflow: () => { ending.fatal = "remote frame exceeded 16 MiB limit"; bye(); ssh.kill(); } }));
    ssh.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    ssh.on("close", (code) => {
      if (ping) clearInterval(ping);
      if (link === ssh) { link = null; sender.linkClosed(); }
      resolve({ code: code ?? 255, stderr, gone, left, down, sawLine });
    });
  });

  // Signals. SIGINT cancels: forward it and give the box 5 s to stop the run,
  // reconnecting for up to 20 s to deliver it; a run other clients follow goes
  // on for them, and the box says so (`left`). SIGTERM and SIGHUP (an agent's
  // tool timeout, a closed terminal) detach a result job, which goes on; they
  // cancel a dev server. A second signal leaves now. Before the box has
  // acknowledged this client, a signal only leaves: the job may be another
  // client's, and the box drops one that nobody acknowledged.
  const onSignal = (name: "SIGINT" | "SIGTERM") => {
    if (leaving) {
      if (leaving === "cancel" && welcomed) bye();
      if (link) setTimeout(interrupt, 1000).unref();
      else interrupt();
      return;
    }
    if (!welcomed) {
      leaving = "cancel";
      interrupt();
      return;
    }
    if (name === "SIGTERM" && needs.lifetime.kind === "result") {
      leaving = "detach";
      // With the result here, this client stays to bring its files and release the run.
      if (over()) return;
      toBox({ t: "detach" });
      if (link) setTimeout(interrupt, 3000).unref();
      else interrupt();
      return;
    }
    leaving = "cancel";
    toBox({ t: "signal", name });
    setTimeout(bye, 5000).unref();
    setTimeout(interrupt, 20_000).unref();
  };
  const sigint = () => onSignal("SIGINT"), sigterm = () => onSignal("SIGTERM");
  process.on("SIGINT", sigint);
  process.on("SIGTERM", sigterm);
  process.on("SIGHUP", sigterm);

  // Providers that stop idle boxes are told the box is busy until its files are here.
  const heartbeat = setInterval(() => { void keepAlive(box).catch(() => undefined); }, 60_000);

  const stopSync = needs.watch ? liveSync(worktree, needs.include, () => link !== null, queue, async (next) => {
    if (next.tree === lastTree) return false;
    debug(`live push ${next.commit.slice(0, 8)}`);
    toBox({ t: "pushed", state: next.commit, ref: await push(box, worktree, next.commit) });
    lastTree = next.tree;
    return true;
  }) : () => undefined;

  let outcome: Attempt | null = input?.overflowed ? { kind: "unreachable", detail: STDIN_OVERFLOW } : null;
  if (!outcome) {
    if (start) toBox({ t: "start", run: start.start });
    if (input) feedInput(input, toBox);
  }
  while (!outcome) {
    const end = interrupted ? null : await Promise.race([connect(), whenInterrupted.then(() => null)]);
    if (ending.refused) { outcome = { kind: "left", message: ending.refused }; break; }
    // With the run's end here, its exit code is this command's, whoever attaches or signals meanwhile.
    if (over() && (interrupted || end?.gone || leaving === "detach" || (byeSent && end?.code === 0))) break;
    if (ending.unsent) { outcome = { kind: "left", message: `could not send this worktree's files to the box (${ending.unsent}); \`${label}\` has not started. Run the same command again.` }; break; }
    if (end && end.left !== null) {
      note(`left run ${runId}: \`${label}\` keeps running on the box for ${end.left} other client${end.left === 1 ? "" : "s"}`);
      outcome = { kind: "done", code: 130 };
      break;
    }
    if (leaving === "detach") {
      const warning = onlyHeartbeat ? " The box cannot keep itself on and may stop at its idle limit before the run ends: pick it up soon and stay attached." : "";
      outcome = { kind: "left", message: `detached: \`${label}\` keeps running on the box (run ${runId}). Run the same command again to pick it up.${warning}` };
      break;
    }
    // A cancelled run that never started, or whose box let it go, is done; nothing is rerun.
    if (leaving === "cancel" && (interrupted || !welcomed || end?.gone || end?.down)) { outcome = { kind: "done", code: 130 }; break; }
    if (!end) continue;
    // A box that is shutting down says so before the command runs, and drops the job: the caller wakes it and starts over.
    if (end.down) { outcome = { kind: "down", detail: end.down }; break; }
    if (end.gone) { outcome = { kind: "gone", gone: end.gone }; break; }
    if (!welcomed && end.code === 199 && !end.sawLine) { outcome = { kind: "no-agent" }; break; }
    const detail = end.stderr.trim().split("\n").at(-1) || `ssh exited ${end.code}`;
    outage.failed();
    if (!welcomed && outage.lasted(20_000)) { outcome = { kind: "unreachable", detail }; break; }
    if (welcomed && !over() && !onlyHeartbeat && outage.hopeless()) { outcome = { kind: "left", message: `detached: could not reach the box for ${outage.length} (${detail}); \`${label}\` keeps running on the box (run ${runId}). Run the same command again to pick it up.` }; break; }
    // With the result here, an undelivered bye only leaves the job for a later run to collect.
    if (over() && outage.lasted(60_000)) break;
    if (over()) debug("the link closed before bye; reconnecting to release the run");
    else if (reconnects === 0) {
      note(welcomed ? `connection to the box dropped (${detail}); \`${label}\` keeps running there. Reconnecting` : `could not reach the box (${detail}); retrying`);
      toldAt = Date.now();
    } else if (Date.now() - toldAt >= 5 * 60_000) {
      note(`still disconnected after ${outage.length}; nothing is lost`);
      toldAt = Date.now();
    }
    await Promise.race([sleep(Math.min(10_000, 1000 * 2 ** reconnects++)), whenInterrupted]);
    if (!end.sawLine && !interrupted && Date.now() - recoveredAt > 60_000) {
      recoveredAt = Date.now();
      box = await Promise.race([recover(box).catch(() => box), whenInterrupted.then(() => box)]);
      forwards.box = box;
    }
  }
  if (input) {
    input.sink = null;
    if (!input.accepted && !input.ended && input.bufferedBytes >= MAX_PRE_WELCOME_STDIN_BYTES) process.stdin.pause();
  }
  stopSync();
  for (const [sig, fn] of [["SIGINT", sigint], ["SIGTERM", sigterm], ["SIGHUP", sigterm]] as const) process.off(sig, fn);
  await work;
  clearInterval(heartbeat);
  await forwards.closeAll();
  if (outcome) return outcome;
  const { record, fatal } = ending;
  if (record) {
    await appendRun(record, box, worktree);
    explain(record);
    return { kind: "done", code: record.exitCode, ...(record.facts ? { facts: record.facts } : {}) };
  }
  note(`box error: ${fatal}`);
  return { kind: "done", code: 1 };
}

async function appendRun(record: RunRecord, box: Box, worktree: Worktree) {
  const file = path.join(ensureDir(cacheDir()), "runs.jsonl");
  await appendJsonlRotated(file, { ...record, box: box.name, repo: worktree.repoKey }, path.join(cacheDir(), "locks", "runs-log"));
}

function explain(record: RunRecord) {
  if (record.outcome === "oom") {
    const command = record.script ?? record.argv.join(" ");
    const key = `remote.${record.script ? `commands.${record.script}.` : ""}memoryGb`;
    note(`${oomAdvice({ command, cause: record.oomCause, limitBytes: record.limitBytes, requestedBytes: record.requestedBytes, boxBytes: record.boxMemoryBytes, key })}.`);
  }
  if (record.waitedMs > 5000) note(`waited ${(record.waitedMs / 1000).toFixed(0)}s for memory on the box`);
}

export const indexFileOf = (worktree: Worktree) => path.join(worktree.gitDir, "vibestack-remote.index");

function boxContext(worktree: Worktree): { provider: Provider; want: BoxWant; machine: MachineConfig } {
  const machine = loadMachine();
  const marker = readMarker(worktree);
  const provider = providerFor(machine, marker);
  const want: BoxWant = { worktree, ...boxRequirements(readProjectLayers(worktree)), pinned: marker?.box ?? null };
  return { provider, want, machine };
}

/**
 * Resolves the box this worktree runs on, sized for the project's largest
 * remote command: a worktree keeps one box, so sizing it for whichever command
 * happened to run first would leave later, larger ones without room.
 */
export async function acquireBox(worktree: Worktree): Promise<{ box: Box; provider: Provider; want: BoxWant; machine: MachineConfig }> {
  const { provider, want, machine } = boxContext(worktree);
  return { box: await provider.acquire(want), provider, want, machine };
}

const exists = (root: string, file: string) => fs.existsSync(path.join(root, file));
const readText = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };

/**
 * Downloads Quint's Rust evaluator from its release, as CI does: Quint's own
 * downloader asks GitHub's API, which limits the addresses boxes share.
 */
const QUINT_EVALUATOR = `v=$(node -p "require('@informalsystems/quint/dist/src/rust/binaryManager.js').QUINT_EVALUATOR_VERSION" 2>/dev/null) || exit 0; d="$HOME/.quint/rust-evaluator-$v"; [ -x "$d/quint_evaluator" ] || { mkdir -p "$d" && curl -fsSL --retry 3 --retry-all-errors "https://github.com/quint-co/quint/releases/download/evaluator/$v/quint_evaluator-$(uname -m)-unknown-linux-gnu.tar.gz" | tar -xz -C "$d"; }`;

function remoteNeedsChromium(root: string): boolean {
  const raw = readText(path.join(root, "vibestack.json"));
  if (!raw) return true;
  let config: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return true;
    config = parsed as Record<string, unknown>;
  } catch {
    return true;
  }
  const stages = config.stages as Record<string, unknown> | undefined;
  const defaults = config.defaults as Record<string, unknown> | undefined;
  const defaultStages = defaults?.stages as Record<string, unknown> | undefined;
  if (stages?.explore === "skip" || defaultStages?.explore === "skip") return false;
  const explore = config.explore as Record<string, unknown> | undefined;
  if (explore?.command || explore?.url) return true;
  const lang = typeof defaults?.lang === "string" ? defaults.lang : undefined;
  const nonWebLangs = new Set(["rust", "python", "solidity", "solana", "swift", "kotlin", "specs-only"]);
  if (lang && nonWebLangs.has(lang)) {
    const owners = ((config.spec as Record<string, unknown> | undefined)?.owners ?? {}) as Record<string, unknown>;
    return Object.values(owners).some((entry) => {
      if (!entry || typeof entry !== "object") return false;
      const owner = entry as Record<string, unknown>;
      const ownerExplore = owner.explore as Record<string, unknown> | undefined;
      const ownerStages = owner.stages as Record<string, unknown> | undefined;
      if (ownerStages?.explore === "skip") return false;
      if (ownerExplore?.command || ownerExplore?.url) return true;
      return owner.lang === "ts" || owner.lang === "vibelang";
    });
  }
  return true;
}

/**
 * Provisioning for a project that names none. A project on vibestack, and vibestack's own checkout, run
 * `doctor --install`, which installs every tool `pnpm check` runs through vibestack's own Playwright and Quint.
 * Non-Node repos with `vibestack.json` or `spec/` use global `vibestack doctor --install` instead of pnpm.
 * Any other project gets Playwright's Chromium when its root declares Playwright and explore is not skipped,
 * and Quint's evaluator where its lockfile has Quint.
 */
export function defaultProvision(root: string): string[] {
  const hasPkg = exists(root, "package.json");
  const manifest = hasPkg ? JSON.parse(readText(path.join(root, "package.json")) || "{}") as Record<string, Record<string, string> | undefined> : {};
  const declares = (name: string) => ["dependencies", "devDependencies"].some((field) => manifest[field]?.[name] !== undefined);
  if (exists(root, "vibestack/spec.ts")) return ["node vibestack/spec.ts doctor --install"];
  if (declares("vibestack")) return ["pnpm exec vibestack doctor --install"];
  if (!hasPkg && (exists(root, "vibestack.json") || exists(root, "spec"))) return ["vibestack doctor --install"];
  return [
    ...((declares("playwright") || declares("@playwright/test")) && remoteNeedsChromium(root) ? ["pnpm exec playwright install --with-deps chromium"] : []),
    ...(readText(path.join(root, "pnpm-lock.yaml")).includes("@informalsystems/quint") ? [QUINT_EVALUATOR] : []),
  ];
}

/** A box that has finished a run of a repository, and the upstream commits its runs were based on: the box holds those. */
interface Seeded { readonly at: string; readonly upstreams?: readonly string[] }

/**
 * The newest commit of HEAD's history that origin has, as far as this clone's remote-tracking branches
 * say; null when they say nothing. A box fetches it, and everything before it, from origin itself.
 */
async function upstreamOf(worktree: Worktree): Promise<string | null> {
  const listed = await git(worktree.path, ["rev-list", "--boundary", "HEAD", "--not", "--remotes=origin"]).then((out) => out.toString().trim(), () => null);
  if (listed === null) return null;
  if (listed === "") return (await git(worktree.path, ["rev-parse", "--verify", "-q", "HEAD"]).then((out) => out.toString().trim(), () => "")) || null;
  return listed.split("\n").find((line) => line.startsWith("-"))?.slice(1) ?? null;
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

const SWEEP_EVERY_MS = 6 * 3_600_000;

/** `gc --stopped` in a process of its own, at most every six hours: deleting long-stopped sandboxes is no command's to wait on. */
function sweepLater() {
  if (Date.now() - (readState<{ at?: number }>("sweep", "boat")?.at ?? 0) < SWEEP_EVERY_MS) return;
  writeState("sweep", "boat", { at: Date.now() });
  const cli = path.join(import.meta.dirname, import.meta.filename.endsWith(".js") ? "cli.js" : "cli.ts");
  spawn(process.execPath, [cli, "gc", "--stopped"], { detached: true, stdio: "ignore" }).unref();
}

export async function runRemote(inv: Invocation): Promise<number> {
  const layers = readProjectLayers(inv.worktree, defaultProvision);
  const needs = requirementsFor(layers, inv.script);
  const indexFile = indexFileOf(inv.worktree);
  // `needs.include` only: outputs are never sent, they only come back.
  const [snap, acquired, upstream] = await Promise.all([
    snapshot({ worktree: inv.worktree.path, indexFile }, { include: needs.include, maxFileBytes: MAX_FILE_BYTES }),
    acquireBox(inv.worktree).then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error: error as Error })),
    upstreamOf(inv.worktree),
    noteSubmodules(inv.worktree).catch(() => undefined),
  ]);
  debug(`snapshot ${snap.commit.slice(0, 8)}, box ${acquired.ok ? acquired.value.box.name : "none"}`);
  if (snap.skipped.length) note(`not sent (over 50 MB): ${snap.skipped.join(", ")}`);
  if (!acquired.ok) return unavailable(inv, acquired.error.message);
  let { box } = acquired.value;
  const { provider, want, machine } = acquired.value;
  const seededKey = digest(`${box.name} ${inv.worktree.repoKey}`);
  const seeded = readState<Seeded>("seeded", seededKey);
  const files = agentFiles();
  const agent = agentDigest(files);
  // Only into a repository that holds what origin has of this history: a box without it fetches origin first, so those commits never cross this link.
  const early = seeded && (upstream === null || seeded.upstreams?.includes(upstream)) ? pushEarly(box, inv.worktree, snap.commit, upstream).catch(() => null) : Promise.resolve(null);
  void provider.keepAlive(box, want).catch(() => undefined);
  try {
    await installAgent(box, machine, false, keptBy(provider, inv.worktree), files, agent);
  } catch {
    box = await provider.recover(want, box).catch(() => box);
    try { await installAgent(box, machine, true, keptBy(provider, inv.worktree), files, agent); } catch (retryError) { return unavailable(inv, (retryError as Error).message); }
  }
  debug("agent ready");
  // stdin: piped input reaches the command; a terminal's stays here.
  const input: Input | null = process.stdin.isTTY ? null : { chunks: [], bufferedBytes: 0, overflowed: false, accepted: false, ended: false, sink: null };
  if (input) {
    process.stdin.on("data", (chunk: Buffer) => {
      if (input.sink) {
        if (!input.accepted && !input.overflowed) {
          if (input.bufferedBytes + chunk.length <= MAX_PRE_WELCOME_STDIN_BYTES) {
            input.chunks.push(chunk);
            input.bufferedBytes += chunk.length;
          } else {
            input.overflowed = true;
            input.chunks.length = 0;
            input.bufferedBytes = 0;
          }
        }
        input.sink({ t: "stdin", data: chunk.toString("base64") });
      } else if (!input.overflowed) {
        input.chunks.push(chunk);
        input.bufferedBytes += chunk.length;
        if (input.bufferedBytes >= MAX_PRE_WELCOME_STDIN_BYTES) process.stdin.pause();
      }
    });
    process.stdin.once("end", () => { input.ended = true; input.sink?.({ t: "stdin-end" }); });
  }
  const env = runEnv(inv.env, needs);
  const request: RunRequest = {
    agent, repoKey: inv.worktree.repoKey, key: inv.worktree.key, worktree: inv.worktree.path, home: os.homedir(), cwd: cwdOf(inv),
    origin: originOf(inv.worktree), upstream, state: snap.commit, tree: snap.tree, head: snap.head,
    delivered: readState<string>("delivered", inv.worktree.key) ?? null, argv: inv.argv, script: inv.script, env, needs,
    job: jobKey(inv, snap, env), stayOn: provider.stayOn(box), packs: packRemote(machine),
  };
  try {
    // Each cure is tried once: a box that is shutting down is woken, a box without this agent gets it.
    const tried = new Set<Attempt["kind"]>();
    for (;;) {
      const result = await attempt({
        worktree: inv.worktree, agent, box, needs, argv: inv.argv, target: { start: request, early }, snap, input,
        keepAlive: (current) => provider.keepAlive(current, want),
        recover: async (failed) => (box = await provider.recover(want, failed)),
      });
      if (result.kind === "done") {
        writeState("seeded", seededKey, { at: new Date().toISOString(), upstreams: [...(seeded?.upstreams ?? []).filter((known) => known !== upstream).slice(-19), ...(upstream ? [upstream] : [])] } satisfies Seeded);
        // The image is this runner's own business: whatever goes wrong with it, the command's exit code stands.
        try {
          if (result.code === 0 && result.facts) afterRun({ provider, worktree: inv.worktree, facts: result.facts, say: note });
          if (loadMachine().providers[provider.name]?.kind === "boat") sweepLater();
        } catch (error) {
          note(`the repository's image was not checked: ${(error as Error).message.split("\n")[0]}`);
        }
        return result.code;
      }
      if (result.kind === "unreachable") return unavailable(inv, result.detail);
      if (result.kind === "left" || result.kind === "gone") return leave(result);
      if (tried.has(result.kind)) return unavailable(inv, result.kind === "down" ? result.detail : "the box agent did not start");
      if (input?.overflowed && !input.accepted) return unavailable(inv, STDIN_OVERFLOW);
      tried.add(result.kind);
      try {
        if (result.kind === "down") box = await wake(provider, want, box, result.detail);
        await installAgent(box, machine, result.kind === "no-agent", keptBy(provider, inv.worktree), files, agent);
      } catch (error) {
        if (result.kind === "down") return unavailable(inv, (error as Error).message);
        note((error as Error).message);
      }
    }
  } finally {
    // A listener on piped stdin would keep this process alive after the run.
    if (input) { process.stdin.removeAllListeners("data"); process.stdin.pause(); }
  }
}

/** A run this client left, or the box lost: the code says "run the same command again". */
function leave(result: Extract<Attempt, { kind: "left" | "gone" }>): number {
  if (result.kind === "left") note(result.message);
  else {
    const { gone } = result;
    const why = gone.why === "stopped" ? gone.detail : gone.why === "restarted" ? "it restarted under it" : "nothing by that id";
    note(`the box no longer has this run (${why}); run the command again`);
  }
  return EXIT_UNAVAILABLE;
}

/**
 * The box said it is shutting down: a stopped sandbox answers ssh for minutes, over the connection this
 * client held open and over a new one. Drops that connection and has the provider bring the box back.
 */
async function wake(provider: Provider, want: BoxWant, box: Box, detail: string): Promise<Box> {
  note(`${detail}; waking it and starting over`);
  return provider.recover(want, box);
}

const cwdOf = (inv: Invocation) => path.relative(inv.worktree.path, inv.cwd).split(path.sep).join("/");

/**
 * Pure. The job a run is: the same worktree, directory, command, script, files and environment make the same job.
 * The files are the snapshot's tree, not its commit, so a `git commit` of them between two runs keeps the job.
 */
export function jobKey(inv: Invocation, snap: Pick<Snapshot, "tree">, env: Readonly<Record<string, string>>): JobKey {
  const plainEnv = Object.fromEntries(Object.entries(env).map(([name, value]) => [remoteJobText(name), value]));
  const key = digest(JSON.stringify([remoteJobText(inv.worktree.key), cwdOf(inv), inv.argv.map((arg) => remoteJobText(arg)), inv.script === null ? null : remoteJobText(inv.script), snap.tree, Object.entries(plainEnv).sort(([a], [b]) => (a < b ? -1 : 1))]), 32);
  if (!isJobKey(key)) throw new Error(`not a job key: ${key}`);
  return key;
}

/** Why a question about a worktree's box has no box to ask: the worktree has none yet, or its sandbox is stopped. */
export class NoBox extends Error {
  readonly why: "none" | "stopped";
  constructor(why: "none" | "stopped", name?: string) {
    super(why === "none" ? "this worktree has no sandbox yet: nothing of it runs or waits on a box" : `sandbox ${name} is stopped: nothing runs there, and finished runs wait on its disk`);
    this.why = why;
  }
}

/**
 * The box this worktree already has, for a question about its runs or files. Never creates a sandbox,
 * and resumes a stopped one only when `resume`: otherwise it throws NoBox, which is the answer.
 */
async function existingBox(worktree: Worktree, resume: boolean) {
  const { provider, want, machine } = boxContext(worktree);
  const found = await provider.existing(want, resume);
  if (found.kind !== "box") throw new NoBox(found.kind, found.kind === "stopped" ? found.name : undefined);
  return { box: found.box, provider, want, machine };
}

/**
 * Runs `box.ts <args>` on the box this worktree already has, installing the agent first when the box lacks
 * this version. `args` may be made from the box, which a command that names it needs.
 */
async function onBox(worktree: Worktree, args: readonly string[] | ((box: Box) => readonly string[]), options: { resume?: boolean; input?: string; timeoutMs?: number } = {}) {
  const found = await existingBox(worktree, options.resume ?? false);
  const files = agentFiles();
  const agent = agentDigest(files);
  const runOnce = () => sshRun(found.box.ssh, agentCommand(agent, typeof args === "function" ? args(found.box) : args), { input: options.input, timeoutMs: options.timeoutMs ?? 60_000 });
  await installAgent(found.box, found.machine, false, keptBy(found.provider, worktree), files, agent);
  let result = await runOnce();
  if (result.code !== 0 && (result.code === 127 || /No such file or directory|Cannot find module|MODULE_NOT_FOUND/.test(result.stderr))) {
    await installAgent(found.box, found.machine, true, keptBy(found.provider, worktree), files, agent);
    result = await runOnce();
  }
  if (result.code !== 0) throw new Error(`the box agent failed: ${result.stderr.trim().split("\n").at(-1) ?? `exit ${result.code}`}`);
  return { ...found, stdout: result.stdout.toString() };
}

const isJobListing = (value: unknown): value is JobListing => typeof value === "object" && value !== null &&
  typeof (value as JobListing).runId === "string" && Array.isArray((value as JobListing).argv) && typeof (value as JobListing).startedAt === "number" &&
  ["preparing", "running", "finished"].includes((value as JobListing).phase);

/** This worktree's jobs on its box: the live ones and the finished ones no client collected, oldest first. `resume`: wake a stopped sandbox to ask. */
export async function boxJobs(worktree: Worktree, resume = false): Promise<JobListing[]> {
  const listed: unknown = JSON.parse((await onBox(worktree, ["jobs", worktree.key], { resume })).stdout);
  if (!Array.isArray(listed) || !listed.every(isJobListing)) throw new Error("the box listed its jobs in a form this client does not read");
  return listed;
}

/** Stops a job on this worktree's box, or forgets a finished one; false when the box has no such job. */
export async function cancelJob(worktree: Worktree, runId: string): Promise<boolean> {
  return (JSON.parse((await onBox(worktree, ["cancel", runId])).stdout) as { stopped?: unknown }).stopped === true;
}

/**
 * Settles this worktree's box for a snapshot (`box.ts seal`): what the snapshot will hold, or how many runs keep
 * the box from being saved now. Resumes a stopped sandbox, and never creates one: an image is of a box that ran.
 */
export async function sealBox(worktree: Worktree): Promise<{ box: Box; sealed: Sealed }> {
  const { node } = requirementsFor(readProjectLayers(worktree), null);
  const { box, stdout } = await onBox(worktree, (target) => ["seal", target.name, worktree.repoKey, worktree.key, node, os.homedir()], { resume: true, timeoutMs: 10 * 60_000 });
  const sealed: unknown = JSON.parse(stdout);
  if (!isSealed(sealed)) throw new Error("the box sealed itself in a form this client does not read");
  return { box, sealed };
}

/**
 * `vibestack-remote attach`: follows a job to its end as the command that started it would, exit code included.
 * Its files come back when this worktree still has the files the job runs on.
 */
export async function attachJob(worktree: Worktree, job: JobListing, tail: number | undefined): Promise<number> {
  const needs = requirementsFor(readProjectLayers(worktree), job.script);
  const [snap, acquired] = await Promise.all([
    snapshot({ worktree: worktree.path, indexFile: indexFileOf(worktree) }, { include: needs.include, maxFileBytes: MAX_FILE_BYTES }),
    existingBox(worktree, true),
  ]);
  let { box } = acquired;
  const { provider, want, machine } = acquired;
  await installAgent(box, machine, false, keptBy(provider, worktree));
  const follow = () => attempt({
    worktree, agent: agentDigest(agentFiles()), box, needs, argv: job.argv, target: { attach: job.runId, tail }, snap, input: null,
    keepAlive: (current) => provider.keepAlive(current, want),
    recover: async (failed) => (box = await provider.recover(want, failed)),
  });
  let result = await follow();
  const tried = new Set<Attempt["kind"]>();
  while ((result.kind === "down" || result.kind === "no-agent") && !tried.has(result.kind)) {
    tried.add(result.kind);
    if (result.kind === "down") box = await wake(provider, want, box, result.detail);
    await installAgent(box, machine, result.kind === "no-agent", keptBy(provider, worktree));
    result = await follow();
  }
  if (result.kind === "done") return result.code;
  if (result.kind === "left" || result.kind === "gone") return leave(result);
  note(result.kind === "no-agent" ? "the box agent did not start" : `could not reach the box: ${result.detail}`);
  return EXIT_UNAVAILABLE;
}

const isOffer = (value: unknown): value is Offer & { files: number; bytes: number } => typeof value === "object" && value !== null &&
  (["base", "result", "ref"] as const).every((key) => typeof (value as Offer)[key] === "string") && typeof (value as { files?: unknown }).files === "number";

/**
 * `vsr pull [glob...]`: brings back the lazy outputs this worktree's box holds now, all of them or the ones
 * the globs match, resuming a stopped sandbox for it. A file edited here keeps this machine's version.
 */
export async function pullOutputs(worktree: Worktree, globs: readonly string[]): Promise<number> {
  const needs = requirementsFor(readProjectLayers(worktree), null);
  const { box, stdout } = await onBox(worktree, ["pull", worktree.repoKey, worktree.key], { resume: true, input: JSON.stringify({ globs, needs }), timeoutMs: 600_000 });
  const offer: unknown = JSON.parse(stdout);
  if (!isOffer(offer)) {
    note(`nothing on the box matches${globs.length ? ` ${globs.join(" ")} among` : ""} the files it keeps for this worktree (remote.lazyOutputs: ${needs.lazyOutputs.join(", ")})`);
    return 1;
  }
  note(`pulling ${offer.files} file${offer.files === 1 ? "" : "s"} (${(offer.bytes / 1024 ** 2).toFixed(1)} MB on the box)`);
  await fetchAndApply(() => box, worktree, offer, `pull-${Date.now().toString(36)}`, null);
  return 0;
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
