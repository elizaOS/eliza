// The box's depot: content-addressed state every worktree of the box shares,
// on the worktrees' device so it is placed by hard link, never copied. Runs on
// the box. Nothing in it is keyed by a worktree path, so a template carries it
// to new boxes whole.
//
//   <depot>/pnpm-store/                     pnpm's store (npm_config_store_dir)
//   <depot>/turbo/<repoKey>/                Turbo's local cache (TURBO_CACHE_DIR)
//   <depot>/spec/<repoKey>/<slug>/<entry>   spec results; <slug> is the cache directory's worktree path, "/" as "~"
//   <depot>/spec/<repoKey>/ledger.json      what the pool shared with other boxes
//   <depot>/provisioned/<repoKey>.json      what provision installed
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boxCache, type BoxCache } from "./packs.ts";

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
});

export type DepotPaths = ReturnType<typeof depotPaths>;

/** A spec cache directory's name in the pool: its worktree-relative path with "/" as "~". */
export const slugOf = (dir: string) => dir.split("/").join("~");

/** The worktree-relative directory a pool slug names; null for one that could leave the worktree or is not a spec cache. */
export function dirOfSlug(slug: string): string | null {
  const parts = slug.split("~");
  const safe = parts.every((part) => part !== "" && part !== "." && part !== ".." && part !== "node_modules" && part !== ".git" && !part.includes("/"));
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

/** Worktree-relative directories down to `depth` levels below `root` ("" for itself), outside node_modules and .git. */
export function dirsUnder(root: string, depth: number): string[] {
  const out: string[] = [];
  const walk = (rel: string, left: number) => {
    out.push(rel);
    if (left === 0) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".git") walk(rel ? `${rel}/${entry.name}` : entry.name, left - 1);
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

/** The environment every setup, provision and command of the worktree runs with: the depot's stores and the pinned Node first on PATH. */
export function depotEnv(want: { readonly depot: Depot; readonly repoKey: string; readonly nodeBin: string; readonly path: string }): Record<string, string> & { PATH: string } {
  const paths = depotPaths(want.depot, want.repoKey);
  return {
    npm_config_store_dir: paths.store,
    TURBO_CACHE_DIR: paths.turbo,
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

/** Removes the files `owned` accepts that were untouched for `keepMs`, then the oldest until the rest fit in `capBytes`. False when `until` passed first. */
async function trim(dir: string, now: number, until: number, keepMs: number, capBytes: number, owned: (file: string) => boolean): Promise<{ freed: number; finished: boolean }> {
  const files = (await filesIn(dir)).filter((f) => owned(f.file)).sort((a, b) => b.mtimeMs - a.mtimeMs);
  let kept = 0;
  let freed = 0;
  for (const f of files) {
    if (now - f.mtimeMs <= keepMs && kept + f.bytes <= capBytes) { kept += f.bytes; continue; }
    if (Date.now() > until) return { freed, finished: false };
    try { await fs.promises.rm(f.file, { force: true }); freed += f.bytes; } catch { /* gone */ }
  }
  return { freed, finished: true };
}

const younger = (file: string, now: number, ms: number) => { try { return now - fs.statSync(file).mtimeMs < ms; } catch { return false; } };

/**
 * At most once a day, by one process at a time: spec pool entries untouched for
 * 30 days and Turbo artifacts untouched for 14 days go, then the oldest of each
 * repository's share until it fits its cap. Stops at `until`; the day counts
 * from a pass that finished, so one cut short is taken up by the next run.
 * Null when a pass finished within the last day or another is under way.
 */
export async function gcDepot(root: string, now: number, until = now + GC_MS): Promise<{ freedBytes: number; finished: boolean } | null> {
  const stamp = path.join(root, "gc-at");
  const claim = path.join(root, "gc-claim");
  if (younger(stamp, now, DAY_MS) || younger(claim, now, GC_CLAIM_MS)) return null;
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(claim, "");
  try {
    const repos = async (kind: string) => { try { return await fs.promises.readdir(path.join(root, kind)); } catch { return []; } };
    const shares = [
      ...(await repos("spec")).map((repo) => {
        const pool = path.join(root, "spec", repo);
        const entry = (file: string) => path.dirname(path.dirname(file)) === pool && dirOfSlug(path.basename(path.dirname(file))) !== null;
        return { dir: pool, keepMs: SPEC_KEEP_MS, capBytes: SPEC_CAP_BYTES, owned: entry };
      }),
      ...(await repos("turbo")).map((repo) => ({ dir: path.join(root, "turbo", repo), keepMs: TURBO_KEEP_MS, capBytes: TURBO_CAP_BYTES, owned: () => true })),
    ];
    let freedBytes = 0;
    for (const share of shares) {
      const { freed, finished } = await trim(share.dir, now, until, share.keepMs, share.capBytes, share.owned);
      freedBytes += freed;
      if (!finished) return { freedBytes, finished };
    }
    fs.writeFileSync(stamp, "");
    return { freedBytes, finished: true };
  } finally {
    fs.rmSync(claim, { force: true });
  }
}
