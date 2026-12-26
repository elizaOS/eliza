// The box's depot: content-addressed state every worktree of the box shares,
// on the worktrees' device so it is placed by hard link, never copied. Runs on
// the box. Nothing in it is keyed by a worktree path, so a template carries it
// to new boxes whole.
//
//   <depot>/pnpm-store/                     pnpm's store (npm_config_store_dir)
//   <depot>/turbo/<repoKey>/                Turbo's local cache, as each worktree's .turbo/cache
//   <depot>/spec/<repoKey>/<slug>/<entry>   spec results; <slug> is the cache directory's worktree path, "/" as "~"
//   <depot>/spec/<repoKey>/ledger.json      what the pool shared with other boxes
//   <depot>/provisioned/<repoKey>.json      what provision installed
//   <depot>/cache/                          the commands' XDG_CACHE_HOME: what provision installs there (Dafny, Playwright's browsers)
import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withLock } from "./lock.ts";
import { boxCache, specPathPart, type BoxCache } from "./packs.ts";

const HOME = os.homedir();
const ROOT = path.join(HOME, ".vibestack");
const DAY_MS = 24 * 60 * 60_000;
/** A spec result nobody used for this long leaves the pool, and is not taken back from a worktree that still holds it. */
export const SPEC_KEEP_MS = 30 * DAY_MS;
const TURBO_KEEP_MS = 14 * DAY_MS;
const SPEC_CAP_BYTES = 4 * 1024 ** 3;
const TURBO_CAP_BYTES = 8 * 1024 ** 3;
const GC_MS = 60_000;
const GC_CLAIM_MS = 10 * 60_000;
const PRUNE_EVERY_MS = 7 * DAY_MS;
const PRUNE_MS = 10 * 60_000;
/** How deep below a worktree a second install (a tool's own node_modules) is looked for. */
const INSTALL_DEPTH = 3;
const SAFE_HOME = /^\/[A-Za-z0-9._/-]+$/;

export interface Depot {
  readonly root: string;
  /** Whether a hard link from the depot reaches the worktree, so pnpm links from its store instead of copying. */
  readonly store: "linked" | "copied";
}

interface Probe extends Depot { readonly home: string; readonly device: number }

/** The paths of one repository's share of the depot. */
export const depotPaths = (depot: Depot, repoKey: string) => ({
  store: path.join(depot.root, "pnpm-store"),
  turbo: path.join(depot.root, "turbo", repoKey),
  pool: path.join(depot.root, "spec", repoKey),
  ledger: path.join(depot.root, "spec", repoKey, "ledger.json"),
  provisioned: path.join(depot.root, "provisioned", `${repoKey}.json`),
  /** The commands' cache home: boat drops what a box adds to ~/.cache when it stops, and a provision record must not outlive what it installed. */
  cache: path.join(depot.root, "cache"),
  /** Held while the store is pruned; an install passes through it first. */
  storeLock: path.join(depot.root, "pnpm-store.lock"),
});

export type DepotPaths = ReturnType<typeof depotPaths>;

/** A spec cache directory's name in the pool: its worktree-relative path with "/" as "~". */
export const slugOf = (dir: string) => dir.split("/").join("~");

/** The worktree-relative directory a pool slug names; null for one that could leave the worktree, lies under node_modules or a hidden directory, or is not a spec cache. */
export function dirOfSlug(slug: string): string | null {
  const parts = slug.split("~");
  const safe = parts.every((part) => part !== "" && !part.includes("/") && specPathPart(part));
  return safe && parts.includes(".spec-cache") ? parts.join("/") : null;
}

const unlink = (file: string) => { try { fs.unlinkSync(file); } catch { /* never made */ } };

function links(from: string, toDir: string): boolean {
  const source = path.join(from, `.probe-${process.pid}`);
  const target = path.join(toDir, `.vibestack-depot-probe-${process.pid}`);
  try {
    fs.mkdirSync(from, { recursive: true });
    fs.writeFileSync(source, "");
    fs.linkSync(source, target);
    return true;
  } catch {
    return false;
  } finally {
    unlink(source);
    unlink(target);
  }
}

function readProbe(file: string): Probe | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Probe>;
    if (typeof value.home === "string" && typeof value.root === "string" && typeof value.device === "number" && (value.store === "linked" || value.store === "copied")) {
      return { home: value.home, root: value.root, device: value.device, store: value.store };
    }
  } catch { /* not probed yet */ }
  return null;
}

/**
 * The depot for a worktree: `<home>/.vibestack-depot` (the laptop's home, which
 * boxes mirror) when a hard link from it reaches the worktree's directory, else
 * `<state>/depot`. A probe that reached it is kept in `<state>/depot.json` per
 * laptop home and device; one that did not is asked again by the next run, so
 * a passing failure never leaves a box copying for good.
 */
export function openDepot(home: string, worktree: string, state = ROOT): Depot {
  const parent = path.dirname(worktree);
  const device = fs.statSync(parent).dev;
  const file = path.join(state, "depot.json");
  const known = readProbe(file);
  if (known && known.home === home && known.device === device && fs.existsSync(known.root)) return { root: known.root, store: known.store };
  const wanted = SAFE_HOME.test(home) && path.resolve(home) === home && home !== "/" ? path.join(home, ".vibestack-depot") : null;
  const fallback = path.join(state, "depot");
  const root = wanted && links(wanted, parent) ? wanted : fallback;
  const store = root === wanted || links(fallback, parent) ? "linked" : "copied";
  if (root === wanted) {
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ home, device, root, store } satisfies Probe));
  }
  return { root, store };
}

/** The depots this box has: the one a probe placed under a laptop's home, and its own fallback. */
export function depotRoots(state = ROOT): string[] {
  const probed = readProbe(path.join(state, "depot.json"))?.root;
  return [...new Set([...(probed ? [probed] : []), path.join(state, "depot")])].filter((root) => fs.existsSync(root));
}

/** Worktree-relative directories down to `depth` levels below `root` ("" for itself), entering only those `enters` accepts: by default all outside node_modules and .git. */
export function dirsUnder(root: string, depth: number, enters: (name: string) => boolean = (name) => name !== "node_modules" && name !== ".git"): string[] {
  const out: string[] = [];
  const walk = (rel: string, left: number) => {
    out.push(rel);
    if (left === 0) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory() && enters(entry.name)) walk(rel ? `${rel}/${entry.name}` : entry.name, left - 1);
    }
  };
  walk("", depth);
  return out;
}

/**
 * The machine's shared Turbo remote cache, when any turbo.json in the worktree
 * (three levels deep, outside node_modules) names it: thenetwork's lives in
 * tools/vibestack, not at the root. With the box token when the machine has
 * one, so what a box writes stays in the box namespace.
 */
export function turboCache(worktree: string, home = HOME): BoxCache | null {
  const cache = boxCache(home);
  if (!cache) return null;
  const names = (dir: string) => {
    try {
      return (JSON.parse(fs.readFileSync(path.join(worktree, dir, "turbo.json"), "utf8")) as { remoteCache?: { apiUrl?: unknown } }).remoteCache?.apiUrl === cache.apiUrl;
    } catch { return false; }
  };
  return dirsUnder(worktree, 3).some(names) ? cache : null;
}

/**
 * Makes the worktree's .turbo/cache, where Turbo keeps its local cache unless told otherwise, the depot's for the
 * repository, so every worktree of the box shares it and it outlives the worktree, when git ignores it there. A
 * directory, not TURBO_CACHE_DIR: a variable reaches every turbo the commands start, scratch projects in tests
 * included. False where git would see the link as a new file to bring back: TURBO_CACHE_DIR does it there.
 */
export function linkTurboCache(worktree: string, target: string): boolean {
  const link = path.join(worktree, ".turbo", "cache");
  try { if (fs.readlinkSync(link) === target) return true; } catch { /* not a link yet */ }
  const ignored = spawnSync("git", ["-C", worktree, "check-ignore", "-q", ".turbo/cache"]).status === 0;
  if (!ignored) return false;
  fs.mkdirSync(target, { recursive: true });
  fs.rmSync(link, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link);
  return true;
}

/** The environment every setup, provision and command of the worktree runs with: the depot's stores and cache home, and the pinned Node first on PATH. */
export function depotEnv(want: { readonly depot: Depot; readonly repoKey: string; readonly nodeBin: string; readonly path: string; readonly turboLinked: boolean }): Record<string, string> & { PATH: string } {
  const paths = depotPaths(want.depot, want.repoKey);
  return {
    npm_config_store_dir: paths.store,
    ...(want.turboLinked ? {} : { TURBO_CACHE_DIR: paths.turbo }),
    XDG_CACHE_HOME: paths.cache,
    PATH: `${want.nodeBin}:${want.path}`,
  };
}

interface Aged { readonly file: string; readonly bytes: number; readonly mtimeMs: number }

async function filesIn(dir: string): Promise<Aged[]> {
  let entries: fs.Dirent[];
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return []; }
  const nested = await Promise.all(entries.map(async (entry): Promise<Aged[]> => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesIn(file);
    if (!entry.isFile()) return [];
    try {
      const stat = await fs.promises.stat(file);
      return [{ file, bytes: stat.size, mtimeMs: stat.mtimeMs }];
    } catch { return []; }
  }));
  return nested.flat();
}

/** What is kept or removed together, and how to find the group a file belongs to. */
interface Share {
  readonly dir: string;
  readonly keepMs: number;
  readonly capBytes: number;
  readonly owned: (file: string) => boolean;
  readonly groupOf: (file: string) => string;
}

/** A Turbo artifact is three files named by its hash; a hit rewrites only its manifest, so the newest of the three says when it was last used. */
const turboHash = (file: string) => path.join(path.dirname(file), /^[0-9a-f]+/.exec(path.basename(file))?.[0] ?? path.basename(file));

/**
 * Removes the groups of files `owned` accepts whose newest file was untouched for `keepMs`, then the oldest groups
 * until the rest fit in `capBytes`. False when `until` passed first.
 */
async function trim(share: Share, now: number, until: number, startedWall: number): Promise<{ freed: number; finished: boolean }> {
  const groups = new Map<string, { files: string[]; bytes: number; mtimeMs: number }>();
  for (const f of (await filesIn(share.dir)).filter((aged) => share.owned(aged.file))) {
    const key = share.groupOf(f.file);
    let group = groups.get(key);
    if (!group) {
      group = { files: [], bytes: 0, mtimeMs: 0 };
      groups.set(key, group);
    }
    group.files.push(f.file);
    group.bytes += f.bytes;
    if (f.mtimeMs > group.mtimeMs) group.mtimeMs = f.mtimeMs;
  }
  let kept = 0;
  let freed = 0;
  for (const group of [...groups.values()].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    if (now - group.mtimeMs <= share.keepMs && kept + group.bytes <= share.capBytes) { kept += group.bytes; continue; }
    if (now + (Date.now() - startedWall) > until) return { freed, finished: false };
    for (const file of group.files) { try { await fs.promises.rm(file, { force: true }); } catch { /* gone */ } }
    freed += group.bytes;
  }
  return { freed, finished: true };
}

const younger = (file: string, now: number, ms: number) => { try { return now - fs.statSync(file).mtimeMs < ms; } catch { return false; } };

/** The token naming this claim's holder, or null while another holder's claim is young. A claim nobody refreshed for GC_CLAIM_MS is a crashed pass's and is taken over. */
function acquireGcClaim(claim: string, now: number): string | null {
  const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
  for (let tries = 0; tries < 2; tries++) {
    try {
      const fd = fs.openSync(claim, "wx");
      try { fs.writeSync(fd, token); } finally { fs.closeSync(fd); }
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (younger(claim, now, GC_CLAIM_MS)) return null;
      fs.rmSync(claim, { force: true });
    }
  }
  return null;
}

const claimHeldBy = (claim: string, token: string): boolean => {
  try { return fs.readFileSync(claim, "utf8") === token; } catch { return false; }
};

/**
 * At most once a day, by one process at a time: spec pool entries untouched for
 * 30 days and Turbo artifacts not hit for 14 days go, then the oldest of each
 * repository's share until it fits its cap. Stops at `until`; the day counts
 * from a pass that finished, so one cut short is taken up by the next run.
 * Null when a pass finished within the last day or another is under way.
 */
export async function gcDepot(root: string, now: number, until = now + GC_MS): Promise<{ freedBytes: number; finished: boolean } | null> {
  const stamp = path.join(root, "gc-at");
  const claim = path.join(root, "gc-claim");
  if (younger(stamp, now, DAY_MS) || younger(claim, now, GC_CLAIM_MS)) return null;
  fs.mkdirSync(root, { recursive: true });
  const token = acquireGcClaim(claim, now);
  if (token === null) return null;
  // A pass scanning a large depot can outlast GC_CLAIM_MS: refresh the claim
  // while it runs, so no second pass takes it over mid-scan, and release
  // only a claim still this pass's, never a successor's.
  const heartbeat = setInterval(() => {
    if (!claimHeldBy(claim, token)) return;
    const at = new Date();
    try { fs.utimesSync(claim, at, at); } catch { /* taken over meanwhile */ }
  }, GC_CLAIM_MS / 4);
  heartbeat.unref();
  const startedWall = Date.now();
  try {
    const repos = async (kind: string) => { try { return await fs.promises.readdir(path.join(root, kind)); } catch { return []; } };
    const shares: Share[] = [
      ...(await repos("spec")).map((repo) => {
        const pool = path.join(root, "spec", repo);
        const entry = (file: string) => path.dirname(path.dirname(file)) === pool && dirOfSlug(path.basename(path.dirname(file))) !== null;
        return { dir: pool, keepMs: SPEC_KEEP_MS, capBytes: SPEC_CAP_BYTES, owned: entry, groupOf: (file: string) => file };
      }),
      ...(await repos("turbo")).map((repo) => ({ dir: path.join(root, "turbo", repo), keepMs: TURBO_KEEP_MS, capBytes: TURBO_CAP_BYTES, owned: () => true, groupOf: turboHash })),
    ];
    let freedBytes = 0;
    for (const share of shares) {
      const { freed, finished } = await trim(share, now, until, startedWall);
      freedBytes += freed;
      if (!finished) return { freedBytes, finished };
    }
    fs.writeFileSync(stamp, "");
    return { freedBytes, finished: true };
  } finally {
    clearInterval(heartbeat);
    if (claimHeldBy(claim, token)) fs.rmSync(claim, { force: true });
  }
}

/** Whether any install under a worktree (its own, or one a tool keeps up to INSTALL_DEPTH below) was made from the pnpm store under `store`. */
function installedFrom(worktree: string, store: string): boolean {
  return dirsUnder(worktree, INSTALL_DEPTH).some((dir) => {
    try {
      const from = /^storeDir: ["']?([^"'\n]+)/m.exec(fs.readFileSync(path.join(worktree, dir, "node_modules", ".modules.yaml"), "utf8"))?.[1] ?? "";
      return from === store || from.startsWith(`${store}/`);
    } catch { return false; }
  });
}

/**
 * Removes what a box upgraded from before the depot still holds and nothing reads, under the box user's `home` and
 * the agent's `state` directory (~/.vibestack): each worktree's `setup` digest, the `provisioned` markers, and, on a
 * sandbox the runner made (`ownHome`), the pnpm store under ~/.local/share/pnpm once no worktree's node_modules was
 * installed from it. A VM reached over ssh may be one its user works on: that store may be theirs.
 */
export function forgetOldState(home: string, state: string, ownHome = Boolean(process.env.BOAT_ID)) {
  let keys: string[];
  try { keys = fs.readdirSync(path.join(state, "state")); } catch { keys = []; }
  for (const key of keys) fs.rmSync(path.join(state, "state", key, "setup"), { force: true });
  fs.rmSync(path.join(state, "provisioned"), { recursive: true, force: true });
  const store = path.join(home, ".local", "share", "pnpm", "store");
  if (!ownHome || !fs.existsSync(store)) return;
  const worktrees = keys.flatMap((key) => { try { return [fs.readFileSync(path.join(state, "state", key, "owned"), "utf8")]; } catch { return []; } });
  if (!worktrees.some((worktree) => installedFrom(worktree, store))) fs.rmSync(store, { recursive: true, force: true });
}

/**
 * `pnpm store prune` on the depot's store, once a week counted from the store's first sight: packages no
 * node_modules links to any more go. Only where node_modules hard-links the store (a copied store has no links to
 * tell by), only while `alone` says no other job is live on the box, and under the lock every install passes
 * through first, so a job that starts meanwhile waits rather than losing a package it just fetched.
 */
async function pruneStore(depot: Depot, repoKey: string, now: number, alone: () => boolean, env: NodeJS.ProcessEnv): Promise<void> {
  const paths = depotPaths(depot, repoKey);
  const stamp = path.join(depot.root, "pnpm-store-pruned");
  if (depot.store !== "linked" || !fs.existsSync(paths.store) || younger(stamp, now, PRUNE_EVERY_MS)) return;
  if (!fs.existsSync(stamp)) { fs.writeFileSync(stamp, ""); return; }
  await withLock(paths.storeLock, async () => {
    if (!alone() || younger(stamp, now, PRUNE_EVERY_MS)) return;
    fs.writeFileSync(stamp, "");
    await new Promise<void>((resolve) => { execFile("pnpm", ["store", "prune"], { env, timeout: PRUNE_MS }, () => resolve()); });
  });
}

export interface Upkeep {
  readonly depot: Depot;
  readonly repoKey: string;
  /** The box user's home and the agent's state directory under it. */
  readonly home: string;
  readonly state: string;
  /** Whether no other job is live on the box. */
  readonly alone: () => boolean;
  /** The environment the worktree's commands run with: its pnpm and its store. */
  readonly env: NodeJS.ProcessEnv;
}

/** After a run, for the next ones: the depot's daily trim, with it what an upgraded box no longer reads while no other job runs, and the pnpm store's weekly prune. */
export async function upkeep(want: Upkeep, now = Date.now()): Promise<void> {
  if ((await gcDepot(want.depot.root, now))?.finished && want.alone()) forgetOldState(want.home, want.state);
  await pruneStore(want.depot, want.repoKey, now, want.alone, want.env);
}
