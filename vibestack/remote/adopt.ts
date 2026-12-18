// A box and its image. An image is a saved copy of one box's whole disk that
// new boxes of the repository start from. It is worth what every worktree
// shares: the depot, the bare repositories, the tools, Node and the provision
// records. The rest was the saved box's alone: its worktrees, their state and
// its jobs. `boxFacts` says what a box holds, so the laptop can tell when the
// image has fallen behind; `seal` settles a box before it is saved; and
// `adoptImage` makes a box that woke as a copy of another drop the rest.
// Runs on the box.
//
//   ~/.vibestack/box    the name this box's client calls it; in a copy, still the saved box's
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { depotPaths, depotRoots, dirOfSlug, gcDepot, openDepot, type Depot } from "./depot.ts";
import { isLive, readJob, runsDir, sweepJobs } from "./job.ts";
import { withLock, writeAtomically } from "./lock.ts";

// eslint-disable-next-line no-control-regex
export function boxText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

export function boxSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "")
}

export function boxValue(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  // Keys are read however they are spelled; string values keep their
  // whitespace, line breaks, controls and ZWNJ/ZWJ, losing only invisible
  // format characters. A normalised key is defined as an own property
  // (so "__proto__" cannot set the prototype), the first of two keys that
  // normalise alike wins, and cycles or nesting past the bound return as-is.
  if (typeof value === "string") return boxSource(value)
  if (depth > 64) return value
  if (Array.isArray(value)) {
    if (seen.has(value)) return value
    seen.add(value)
    const items = value.map((item) => boxValue(item, depth + 1, seen))
    seen.delete(value)
    return items
  }
  if (typeof value === "object" && value !== null) {
    if (seen.has(value)) return value
    seen.add(value)
    const plain: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const name = boxText(key)
      if (Object.hasOwn(plain, name)) continue
      Object.defineProperty(plain, name, { value: boxValue(item, depth + 1, seen), enumerable: true, writable: true, configurable: true })
    }
    seen.delete(value)
    return plain
  }
  return value
}

export function boxName(value: unknown): string {
  return typeof value === "string" ? boxText(value) : ""
}

const HOME = os.homedir();
const ROOT = path.join(HOME, ".vibestack");
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const NODE_VERSION = /^\d+\.\d+\.\d+$/;
const SPEC_RESULT = /\.json\.(?:zst|gz)$/;
const SYNC_MS = 120_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const readText = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };
const readJson = (file: string): unknown => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const dirsIn = (dir: string) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { return []; } };
const namesIn = (dir: string) => { try { return fs.readdirSync(dir); } catch { return []; } };
const digest = (...parts: readonly string[]) => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24);

const writeWhole = (file: string, text: string) => writeAtomically(file, text);

// ------------------------------------------------------------- facts

/** What a box holds of the things an image carries to new boxes. */
export interface BoxFacts {
  /** Digest of the setup steps the worktree has run and the inputs they ran against; "" when it ran none. */
  readonly setup: string;
  /** Digest of the provision commands and the tool homes they left; "" when the repository was never provisioned here. */
  readonly provision: string;
  /** The exact Node the worktree's commands run with. */
  readonly node: string;
  /** Spec results in the repository's pool. */
  readonly specResults: number;
  /** The depot's root: an image warms only the boxes that keep their depot at the same path. */
  readonly depot: string;
}

// Judges the normalised copy: consumers must re-normalise (boxValue) before
// reading fields off a value this guard accepted, since the original may
// spell its keys with invisible characters.
export const isBoxFacts = (value: unknown): value is BoxFacts => { const plain = boxValue(value) as Record<string, unknown>; return isRecord(plain) && typeof plain.setup === "string" && typeof plain.provision === "string" && typeof plain.node === "string" && typeof plain.specResults === "number" && typeof plain.depot === "string"; };

/** The tool homes of a provision record, without the package database's size and time: an unattended upgrade is not a new provision. */
function provisionDigest(file: string): string {
  const record = readJson(file);
  if (!isRecord(record) || typeof record.commands !== "string") return "";
  const tools = Array.isArray(record.tools) ? record.tools.filter((tool): tool is string => typeof tool === "string" && !tool.startsWith("dpkg ")) : [];
  return digest(record.commands, ...tools);
}

const specResults = (pool: string) => dirsIn(pool).filter((slug) => dirOfSlug(slug) !== null)
  .reduce((sum, slug) => sum + namesIn(path.join(pool, slug)).filter((name) => SPEC_RESULT.test(name)).length, 0);

/** Reads directory listings and two small records: cheap after every run, and safe on a disk that is still hydrating. */
export function boxFacts(want: { readonly stateDir: string; readonly depot: Depot; readonly repoKey: string; readonly node: string }): BoxFacts {
  const paths = depotPaths(want.depot, want.repoKey);
  const setup = readText(path.join(want.stateDir, "setup.json"));
  return { setup: setup === null ? "" : digest(setup), provision: provisionDigest(paths.provisioned), node: want.node, specResults: specResults(paths.pool), depot: want.depot.root };
}

// ------------------------------------------------------------- seal

export interface SealRequest {
  /** The name the client calls this box. */
  readonly box: string;
  readonly repoKey: string;
  /** The worktree whose box this is. */
  readonly key: string;
  readonly node: string;
  /** The laptop's home directory, as in RunRequest. */
  readonly home: string;
}

/** What a sealed box holds, or how many jobs keep it from being saved now. */
export type Sealed = { readonly facts: BoxFacts; readonly busy: 0 } | { readonly facts: null; readonly busy: number };

export const isSealed = (value: unknown): value is Sealed => isRecord(value) && typeof value.busy === "number"
  && (value.busy === 0 ? isBoxFacts(value.facts) : value.facts === null);

/** `box.ts seal <box> <repoKey> <worktreeKey> <node> <home>`. */
export function sealRequest(args: readonly string[]): SealRequest | null {
  const [box, repoKey, key, node, home] = args.map((arg) => boxText(arg));
  const named = [box, repoKey, key].every((name) => name !== undefined && NAME.test(name));
  return args.length === 5 && named && NODE_VERSION.test(node!) && path.isAbsolute(home!) ? { box: box!, repoKey: repoKey!, key: key!, node: node!, home: home! } : null;
}

const jobIds = () => dirsIn(runsDir()).filter((name) => name !== "by-job");

/** Jobs a snapshot would catch half done: one still preparing (an install, a provision), or a check or build that is running. A dev server that is up writes nothing an image keeps. */
function unsettled(): number {
  return jobIds().filter((runId) => {
    const state = readJob(runId);
    return state?.s === "live" && isLive(runId, state) && !(state.phase === "running" && state.info?.kind === "service");
  }).length;
}

/**
 * Settles the box for a snapshot and says what the snapshot will hold. With a
 * job that is still writing, it does nothing and counts those jobs. Otherwise
 * it forgets the jobs nobody can collect any more, trims the depot when that
 * is due, records the box's name, so a copy can tell it is one, and flushes
 * what is written to disk. Jobs a client may still collect stay: this box goes
 * on serving them, and a copy drops them when it adopts the image.
 */
export async function seal(request: SealRequest, now = Date.now()): Promise<Sealed> {
  const stateDir = path.join(ROOT, "state", request.key);
  const worktree = readText(path.join(stateDir, "owned"));
  if (worktree === null) throw new Error("this worktree has not run on its box yet: run a command in it first");
  const busy = unsettled();
  if (busy > 0) return { facts: null, busy };
  sweepJobs(now);
  const depot = openDepot(request.home, worktree);
  await gcDepot(depot.root, now);
  writeWhole(path.join(ROOT, "box"), request.box);
  spawnSync("sync", { stdio: "ignore", timeout: SYNC_MS });
  return { facts: boxFacts({ stateDir, depot, repoKey: request.repoKey, node: request.node }), busy: 0 };
}

// ------------------------------------------------------------- adopt

/** `from`: the box this one was a copy of, null when it was none. `removed`: the worktrees it dropped. */
export interface Adopted { readonly from: string | null; readonly removed: readonly string[] }

export const isAdopted = (value: unknown): value is Adopted => isRecord(value) && (value.from === null || typeof value.from === "string")
  && Array.isArray(value.removed) && value.removed.every((dir) => typeof dir === "string");

const inside = (parent: string, child: string) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** Removes a worktree directory and the directories it leaves empty above it, unless one of `kept` lies in it. */
function dropWorktree(dir: string, kept: readonly string[]): boolean {
  if (!path.isAbsolute(dir) || path.resolve(dir) !== dir || dir === "/" || kept.some((keep) => inside(dir, keep))) return false;
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  for (let parent = path.dirname(dir); parent !== "/" && !kept.some((keep) => inside(parent, keep)); parent = path.dirname(parent)) {
    try { fs.rmdirSync(parent); } catch { break; }
  }
  return true;
}

/** Every worktree but `keepKey`'s: its directory, then its state, so a crash between the two leaves the state that names the directory. */
function dropWorktrees(keepKey: string): string[] {
  const states = path.join(ROOT, "state");
  const kept = [HOME, ROOT, ...depotRoots(), ...[readText(path.join(states, keepKey, "owned"))].filter((dir) => dir !== null)];
  const removed: string[] = [];
  for (const key of dirsIn(states).filter((name) => name !== keepKey)) {
    const worktree = readText(path.join(states, key, "owned"));
    if (worktree !== null && dropWorktree(worktree, kept)) removed.push(worktree);
    fs.rmSync(path.join(states, key), { recursive: true, force: true });
  }
  const fallbacks = path.join(HOME, "vs");
  for (const key of dirsIn(fallbacks).filter((name) => name !== keepKey)) {
    if (dropWorktree(path.join(fallbacks, key), kept)) removed.push(path.join(fallbacks, key));
  }
  return removed;
}

/** The refs the other worktrees left in the bare repositories, which pin their outputs; with `prune`, also the records of worktrees whose directories are gone. */
function dropRefs(keepKey: string, prune: boolean) {
  for (const repo of dirsIn(path.join(ROOT, "repos"))) {
    const bare = path.join(ROOT, "repos", repo);
    try {
      const refs = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/vs/"], { cwd: bare, encoding: "utf8" }).split("\n")
        .filter((ref) => ref && !ref.startsWith(`refs/vs/${keepKey}/`));
      if (refs.length) execFileSync("git", ["update-ref", "--stdin"], { cwd: bare, input: refs.map((ref) => `delete ${ref}\n`).join("") });
      if (prune) execFileSync("git", ["worktree", "prune"], { cwd: bare });
    } catch { /* a repository git cannot read is seeded again by the next run */ }
  }
}

/**
 * Every job that is not running on this boot: a copy's are the saved box's, and a start with the same key would join one.
 * With `keepKey`, that worktree's jobs stay: on a box that served it before it knew it was a copy, they are its own.
 */
function dropJobs(keepKey: string | null) {
  const dir = runsDir();
  for (const name of namesIn(dir).filter((entry) => entry !== "by-job")) {
    const runId = name.replace(/\.(?:sock|log)$/, "");
    const state = readJob(runId);
    if (!isLive(runId, state) && (keepKey === null || state?.info?.key !== keepKey)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
  for (const key of namesIn(path.join(dir, "by-job"))) {
    const runId = readText(path.join(dir, "by-job", key));
    if (runId === null || !fs.existsSync(path.join(dir, runId))) fs.rmSync(path.join(dir, "by-job", key), { force: true });
  }
}

/**
 * The ledgers of the pool say which packs this box published and which
 * results it has yet to publish; in a copy that is the saved box's doing. The
 * copy holds those packs' results, so they become packs it has imported, and
 * it owes the shared store nothing: the saved box still publishes what it had
 * not. `keepFresh`: a box that served its worktree before it knew it was a copy
 * keeps the results it has yet to publish, since some are its own. Fields this
 * module does not know (packs.ts's stamp of the box that wrote the ledger) stay as they are.
 */
function disownLedgers(now: string, keepFresh: boolean) {
  for (const root of depotRoots()) {
    for (const repo of dirsIn(path.join(root, "spec"))) {
      const file = path.join(root, "spec", repo, "ledger.json");
      const ledger = readJson(file);
      if (!isRecord(ledger)) continue;
      const imported: Record<string, unknown> = isRecord(ledger.imported) ? { ...ledger.imported } : {};
      for (const ref of Array.isArray(ledger.published) ? ledger.published as unknown[] : []) {
        if (isRecord(ref) && typeof ref.sha256 === "string") imported[ref.sha256] = now;
      }
      writeWhole(file, JSON.stringify({ ...ledger, imported, published: [], ...(keepFresh ? {} : { fresh: [] }) }));
    }
  }
}

/** Locks the snapshot caught held: their holders were the saved box's processes, and a process of this box may have the same id. */
function dropLocks(keepKey: string) {
  const withBreaker = (lock: string) => [lock, `${lock}.break`];
  const locks = [
    ...withBreaker(path.join(ROOT, "lock")),
    ...withBreaker(path.join(ROOT, "state", keepKey, "lock")),
    ...namesIn(ROOT).filter((name) => /^node-.*\.lock(?:\.break)?$/.test(name)).map((name) => path.join(ROOT, name)),
    ...depotRoots().flatMap((root) => [
      ...withBreaker(path.join(root, "provisioned", "lock")),
      ...withBreaker(path.join(root, "pnpm-store.lock")),
      path.join(root, "gc-claim"),
      ...dirsIn(path.join(root, "spec")).flatMap((repo) => ["lock", "exchange"].flatMap((kind) => withBreaker(path.join(root, "spec", repo, `ledger.json.${kind}`)))),
    ]),
  ];
  for (const lock of locks) fs.rmSync(lock, { recursive: true, force: true });
}

/** What `Adopted.from` says of a copy of an image saved before boxes recorded their names. */
export const OLDER_IMAGE = "an image saved by an older vibestack";

/**
 * Called before a client's first run on a box, with the name the client calls
 * it, on a provider whose boxes each serve one worktree. A box that recorded
 * another name woke as a copy of that box: it keeps the depot, the bare
 * repositories, the tools, Node and the provision records, and removes every
 * worktree but `keepKey`'s with its state, every job, and the saved box's
 * claims on the pool's ledgers and on locks. A box that recorded no name is a
 * copy of an older image when it holds another worktree's state; it may have
 * served `keepKey` for days, so that worktree's jobs, unpublished results and
 * locks stay, and the other worktrees go last, so a crash midway still leaves
 * the state that marks it a copy. The name is recorded last, so the next call
 * finishes what a crash left; a box that already has the name does nothing.
 */
export function adoptImage(boxName: string, keepKey: string): Promise<Adopted> {
  const file = path.join(ROOT, "box");
  return withLock(path.join(ROOT, "adopt.lock"), () => {
    const recorded = readText(file);
    if (recorded === boxName) return { from: null, removed: [] };
    const older = recorded === null && dirsIn(path.join(ROOT, "state")).some((key) => key !== keepKey);
    let removed: string[] = [];
    if (recorded !== null || older) {
      disownLedgers(new Date().toISOString(), older);
      dropJobs(older ? keepKey : null);
      dropRefs(keepKey, false);
      if (!older) dropLocks(keepKey);
      removed = dropWorktrees(keepKey);
      dropRefs(keepKey, true);
    }
    writeWhole(file, boxName);
    return { from: older ? OLDER_IMAGE : recorded, removed };
  });
}
