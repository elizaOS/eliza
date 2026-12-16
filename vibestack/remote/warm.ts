// The depot's spec pool: every spec result one worktree of a repository
// computed, placed by hard link in every other worktree of the box before its
// command runs. Spec cache directories are found, not configured: each
// `.spec-cache` (and its subdirectories) outside node_modules and hidden
// directories. Entry files are named by what decides them and written whole by
// rename, so one inode can sit in many directories; only names that look like
// entries ever move. Runs on the box.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { depotPaths, dirOfSlug, dirsUnder, slugOf, SPEC_KEEP_MS, type Depot, type DepotPaths } from "./depot.ts";
import { withLock, withLockBy, writeAtomically } from "./lock.ts";
import { emptyLedger, ENTRY_FORMATS, entryFormat, exchange, platformClass, shareParts, specPathPart, type EntryFormat, type Exchanged, type Ledger, type PackRemote, type Published } from "./packs.ts";

const HARVEST_MS = 5 * 60_000;
/** How long the first exchange before seeding may take: bounded so a slow cache never stalls a cold run. */
const FIRST_SHARE_MS = 30_000;
/** How long the exchange after a command may take: the owner waits for it, the exit code does not. */
const LAST_SHARE_MS = 2 * 60_000;
const SPEC_CACHE = ".spec-cache";
/** thenetwork's deepest is tools/vibestack/vibestack/studio/.spec-cache. */
const SPEC_DEPTH = 5;
const SPEC_SUBDIR_DEPTH = 3;
/** Loose on purpose: this module places entry files, and reads one only to learn which format a directory's cache.ts writes. */
const ENTRY_FILE = /^[a-z]+-(?:.*-)?[0-9a-f]{24}\.json\.(?:zst|gz)$/;

/** What the pool did for one run; kept in its RunRecord. */
export interface WarmReport {
  readonly seeded: number;
  readonly harvested: number;
  readonly pulled: number;
  readonly pulledBytes: number;
  readonly pushed: number;
  readonly pushedBytes: number;
  readonly rejected: number;
  readonly store: "linked" | "copied";
}

const entriesIn = (dir: string) => { try { return fs.readdirSync(dir).filter((name) => ENTRY_FILE.test(name)); } catch { return []; } };
const namesIn = (dir: string) => { try { return new Set(fs.readdirSync(dir)); } catch { return new Set<string>(); } };
const statOf = (file: string) => fs.statSync(file, { throwIfNoEntry: false }) ?? null;
const giveTimes = (file: string, of: fs.Stats) => { try { fs.utimesSync(file, of.atimeMs / 1000, of.mtimeMs / 1000); } catch { /* gone meanwhile */ } };

/**
 * Puts `from` at `to` whole, never in part: a hard link, or a copy with the
 * same times where the depot is on another device, made under another name
 * and renamed when it copies or replaces. False when it could not, or when
 * `to` was there and `how.replace` is off.
 */
function place(from: string, to: string, how: { readonly store: Depot["store"]; readonly replace: boolean }): boolean {
  const crossDevice = (error: unknown) => (error as NodeJS.ErrnoException).code === "EXDEV";
  const staged = `${to}.${process.pid}.${randomBytes(4).toString("hex")}.part`;
  try {
    let copy = how.store === "copied";
    if (!copy && !how.replace) {
      try { fs.linkSync(from, to); return true; } catch (error) { if (!crossDevice(error)) return false; }
      copy = true;
    }
    if (!how.replace && fs.existsSync(to)) return false;
    fs.rmSync(staged, { force: true });
    if (!copy) {
      try { fs.linkSync(from, staged); } catch (error) { if (!crossDevice(error)) return false; copy = true; }
    }
    if (copy) {
      const made = fs.statSync(from);
      fs.copyFileSync(from, staged);
      giveTimes(staged, made);
    }
    fs.renameSync(staged, to);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

/**
 * Places each pool entry a worktree's spec cache directories lack, creating a
 * `.spec-cache` a new worktree has not made yet wherever the directory that
 * holds it exists: a package this branch lacks gets none. Returns how many it placed.
 */
export function seedPool(pool: string, worktree: string, store: Depot["store"]): number {
  let seeded = 0;
  for (const slug of namesIn(pool)) {
    const dir = dirOfSlug(slug);
    const names = dir ? entriesIn(path.join(pool, slug)) : [];
    if (!dir || names.length === 0) continue;
    const parts = dir.split("/");
    if (!statOf(path.join(worktree, ...parts.slice(0, parts.indexOf(SPEC_CACHE))))?.isDirectory()) continue;
    const to = path.join(worktree, dir);
    try { fs.mkdirSync(to, { recursive: true }); } catch { continue; }
    const have = namesIn(to);
    for (const name of names) if (!have.has(name) && place(path.join(pool, slug, name), path.join(to, name), { store, replace: false })) seeded++;
  }
  return seeded;
}

/**
 * The worktree's spec cache directories, worktree-relative: every `.spec-cache` down to SPEC_DEPTH, and its
 * subdirectories, outside node_modules and hidden directories: `.cache/selftest/.spec-cache` is a test's scratch.
 */
export function specDirs(worktree: string): string[] {
  const found = new Set<string>();
  for (const dir of dirsUnder(worktree, SPEC_DEPTH, specPathPart)) {
    if (path.basename(dir) !== SPEC_CACHE) continue;
    for (const sub of dirsUnder(path.join(worktree, dir), SPEC_SUBDIR_DEPTH, specPathPart)) found.add(sub ? `${dir}/${sub}` : dir);
  }
  return [...found];
}

function ledgerText(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim() : "";
}

const isFormat = (value: unknown): value is EntryFormat => ENTRY_FORMATS.some((format) => format === ledgerText(value).toLowerCase());

function ledgerFormat(value: unknown): EntryFormat {
  return ledgerText(value).toLowerCase() as EntryFormat;
}
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function parseLedger(value: unknown): Ledger {
  if (!isObject(value)) return emptyLedger;
  const { box, imported, published, fresh, reads } = value;
  const plainPublished = Array.isArray(published) ? published.map((ref) => isObject(ref) ? { ...ref, sha256: ledgerText(ref.sha256).toLowerCase(), bytes: Number(ref.bytes), entries: Number(ref.entries), at: ledgerText(ref.at), format: ledgerFormat(ref.format) } : ref) : published;
  const isPublished = (ref: unknown) => isObject(ref) && typeof ref.sha256 === "string" && ref.sha256 !== "" && typeof ref.bytes === "number" && Number.isFinite(ref.bytes) && ref.bytes >= 0
    && typeof ref.entries === "number" && Number.isFinite(ref.entries) && ref.entries >= 0 && typeof ref.at === "string" && ref.at !== "" && isFormat(ref.format);
  const importedEntries = isObject(imported) ? Object.entries(imported).map(([sha, at]): [string, unknown] => [ledgerText(sha).toLowerCase(), typeof at === "string" ? ledgerText(at) : at]) : [];
  const readEntries = isObject(reads) ? Object.entries(reads).map(([slug, format]): [string, unknown] => [ledgerText(slug), format]) : [];
  const collides = (entries: readonly (readonly [string, unknown])[]) => new Set(entries.map(([key]) => key)).size !== entries.length;
  if (typeof box !== "string" || ledgerText(box) === "" || !isObject(imported) || collides(importedEntries) || !importedEntries.every(([sha, at]) => sha !== "" && typeof at === "string" && at !== "")) return emptyLedger;
  if (!Array.isArray(plainPublished) || !plainPublished.every(isPublished) || !Array.isArray(fresh) || !fresh.every((item) => typeof item === "string" && ledgerText(item) !== "")) return emptyLedger;
  if (!isObject(reads) || collides(readEntries) || !readEntries.every(([slug, format]) => slug !== "" && isFormat(format))) return emptyLedger;
  return { box: ledgerText(box), imported: Object.fromEntries(importedEntries), published: plainPublished as Published[], fresh: fresh.map((item) => ledgerText(item)), reads: Object.fromEntries(readEntries.map(([slug, format]) => [slug, ledgerFormat(format)])) };
}

function readLedger(file: string): Ledger {
  try { return parseLedger(JSON.parse(fs.readFileSync(file, "utf8").replace(/^[\s\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]+/gu, ""))); } catch { return emptyLedger; }
}

/** Rewrites the ledger under its lock, unless `change` hands back the ledger it was given: every worktree of the box harvests into it. */
function updateLedger(file: string, change: (ledger: Ledger) => Ledger): Promise<void> {
  return withLock(`${file}.lock`, () => {
    const before = readLedger(file);
    const after = change(before);
    if (after === before) return;
    writeAtomically(file, JSON.stringify(after));
  });
}

/** The format of the newest of `names` in `dir` that is an entry at all: what the cache.ts serving that directory writes now. */
function writtenFormat(dir: string, names: readonly string[]): EntryFormat | null {
  const newestFirst = names.map((name) => ({ name, at: statOf(path.join(dir, name))?.mtimeMs ?? 0 })).sort((a, b) => b.at - a.at);
  for (const { name } of newestFirst.slice(0, 3)) {
    try {
      const format = entryFormat(name, fs.readFileSync(path.join(dir, name)));
      if (format) return format;
    } catch { /* gone meanwhile */ }
  }
  return null;
}

/** The pool's entries used within SPEC_KEEP_MS, as "<slug>/<name>". */
function recentPool(pool: string, now: number): string[] {
  let slugs: string[];
  try { slugs = fs.readdirSync(pool).filter((slug) => dirOfSlug(slug) !== null); } catch { return []; }
  return slugs.flatMap((slug) => entriesIn(path.join(pool, slug))
    .filter((name) => now - (statOf(path.join(pool, slug, name))?.mtimeMs ?? 0) <= SPEC_KEEP_MS)
    .map((name) => `${slug}/${name}`));
}

/**
 * Places the worktree's entries the pool lacks, and those the worktree made
 * again since (a newer file that is not the pool's own): the worktree's cache
 * deletes a copy it cannot read and recomputes it. An entry unused for
 * SPEC_KEEP_MS stays out. With `sharing`, the ledger learns the format each
 * directory with such entries writes, and with "rw" the entries new to the
 * pool, and replacements of another size, once each, as fresh: without a
 * store to publish to nothing would ever take them off that list. A box with
 * no ledger it can read (one upgraded from an older ledger, or sharing for the
 * first time) lists the pool's recent entries too, once: harvests never find
 * them new. Returns how many were new.
 */
export async function harvest(paths: DepotPaths, worktree: string, store: Depot["store"], sharing: PackRemote["mode"] | null, now = Date.now()): Promise<number> {
  const fresh: string[] = [];
  const written: Record<string, EntryFormat> = {};
  for (const dir of specDirs(worktree)) {
    const names = entriesIn(path.join(worktree, dir));
    if (names.length === 0) continue;
    const slug = slugOf(dir);
    const to = path.join(paths.pool, slug);
    fs.mkdirSync(to, { recursive: true });
    const have = namesIn(to);
    const made: string[] = [];
    for (const name of names) {
      const from = path.join(worktree, dir, name);
      const mine = statOf(from);
      const held = mine && have.has(name) ? statOf(path.join(to, name)) : null;
      if (!mine || (held ? Math.floor(mine.mtimeMs) <= Math.floor(held.mtimeMs) || (mine.dev === held.dev && mine.ino === held.ino) : now - mine.mtimeMs > SPEC_KEEP_MS)) continue;
      if (held && store === "copied" && mine.size === held.size) giveTimes(path.join(to, name), mine);
      else if (place(from, path.join(to, name), { store, replace: held !== null }) && mine.size !== held?.size) made.push(name);
    }
    fresh.push(...made.map((name) => `${slug}/${name}`));
    const format = sharing && made.length > 0 ? writtenFormat(to, made) : null;
    if (format) written[slug] = format;
  }
  if (sharing) await updateLedger(paths.ledger, (ledger) => {
    const listed = new Set(ledger.fresh);
    const offered = ledger === emptyLedger ? [...new Set([...fresh, ...recentPool(paths.pool, now)])] : fresh;
    const news = sharing === "rw" ? offered.filter((item) => !listed.has(item)) : [];
    const learned = Object.entries(written).some(([slug, format]) => ledger.reads[slug] !== format);
    return news.length > 0 || learned ? { ...ledger, fresh: [...ledger.fresh, ...news], reads: { ...ledger.reads, ...written } } : ledger;
  });
  return fresh.length;
}

/** Pure. The ledger after one exchange: what the exchange returned, whole, plus the entries harvested while it ran and the formats harvests have learned. */
export function ledgerAfter(before: Ledger, returned: Ledger, now: Ledger): Ledger {
  const known = new Set(before.fresh);
  return { ...returned, fresh: [...new Set([...returned.fresh, ...now.fresh.filter((item) => !known.has(item))])], reads: now.reads };
}

/** What the exchanges of one run did, summed, with the first trouble any of them had. */
export type ShareTotals = Omit<Exchanged, "ledger">;
const NOTHING_SHARED: ShareTotals = { pulled: 0, pulledBytes: 0, pushed: 0, pushedBytes: 0, rejected: 0, landed: 0, merged: 0, trouble: null };
const plus = (a: ShareTotals, b: ShareTotals): ShareTotals => ({
  pulled: a.pulled + b.pulled, pulledBytes: a.pulledBytes + b.pulledBytes, pushed: a.pushed + b.pushed, pushedBytes: a.pushedBytes + b.pushedBytes,
  rejected: a.rejected + b.rejected, landed: a.landed + b.landed, merged: a.merged + b.merged, trouble: a.trouble ?? b.trouble,
});

export interface WarmWant {
  readonly depot: Depot;
  readonly repoKey: string;
  readonly worktree: string;
  /** The exact Node the commands run with. */
  readonly node: string;
  readonly packs: PackRemote | null;
  /** How many entries seedPool placed before the command. */
  readonly seeded: number;
  /** What pullPool already exchanged before seedPool, if anything. */
  readonly initial?: ShareTotals;
  readonly say: (text: string) => void;
}

export interface Warming {
  /** Resolves once the command is over and what it computed is in the pool, with what the pool did until then. */
  readonly report: Promise<WarmReport>;
  /** Resolves after the last exchange with other boxes, which starts when the command is over and never holds its exit code. */
  readonly shared: Promise<void>;
}

/** One exchange for a repository, done by `deadline` (epoch ms) whether it waits for another run's exchange or runs: null when that one held its turn past the deadline. */
function swapPacks(paths: DepotPaths, repoKey: string, node: string, packs: PackRemote, deadline: number): Promise<ShareTotals | null> {
  return withLockBy(`${paths.ledger}.exchange`, deadline, async () => {
    const before = readLedger(paths.ledger);
    const { ledger, ...did } = await exchange(packs, { key: repoKey, platformClass: platformClass(node), pool: paths.pool }, before, deadline);
    await updateLedger(paths.ledger, (now) => ledgerAfter(before, ledger, now));
    return did;
  }, null);
}

/**
 * One exchange before seeding, so a fresh box starts with other boxes' spec results: over within `ms` however long
 * another run holds the exchange, and at once when `cancelled` resolves. Never throws: what went wrong is its `trouble`.
 */
export async function pullPool(want: Pick<WarmWant, "depot" | "repoKey" | "node" | "packs">, cancelled: Promise<unknown>, ms = FIRST_SHARE_MS): Promise<ShareTotals> {
  const { packs } = want;
  if (!packs) return NOTHING_SHARED;
  const swapped = swapPacks(depotPaths(want.depot, want.repoKey), want.repoKey, want.node, packs, Date.now() + ms)
    .then((did) => did ?? NOTHING_SHARED, (error: unknown): ShareTotals => ({ ...NOTHING_SHARED, trouble: (error as Error).message }));
  return Promise.race([swapped, cancelled.then(() => NOTHING_SHARED)]);
}

/**
 * Runs for as long as `child` does: every `everyMs`, and once after it exits
 * whatever its exit code, harvests the worktree into the pool and, with a
 * PackRemote, exchanges packs. Harvests never wait for an exchange; exchanges
 * of one repository take turns across the box's runs, each over within
 * `everyMs`, the last within LAST_SHARE_MS. The run gets one line for all of
 * it once the command is over, with the first thing that went wrong, and none
 * when nothing was seeded, harvested or exchanged.
 */
export function around(want: WarmWant, child: { readonly exited: Promise<unknown> }, everyMs = HARVEST_MS): Warming {
  const paths = depotPaths(want.depot, want.repoKey);
  const sharing = want.packs?.mode ?? null;
  let harvested = 0;
  let shared = want.initial ?? NOTHING_SHARED;
  let failure: string | null = null;
  const failed = (error: unknown) => { failure ??= (error as Error).message; };
  let harvests = Promise.resolve();
  let exchanges = Promise.resolve();
  let over = false;
  const gather = () => (harvests = harvests.then(async () => { harvested += await harvest(paths, want.worktree, want.depot.store, sharing); }).catch(failed));
  const share = (ms: number) => {
    const { packs } = want;
    if (!packs) return exchanges;
    return (exchanges = exchanges.then(async () => { shared = plus(shared, await swapPacks(paths, want.repoKey, want.node, packs, Date.now() + ms) ?? NOTHING_SHARED); }).catch(failed));
  };
  const timer = setInterval(() => { void gather().then(() => (over ? undefined : share(everyMs))); }, everyMs);
  const gathered = child.exited.catch(() => undefined).then(() => {
    over = true;
    clearInterval(timer);
    return gather();
  });
  const report = gathered.then((): WarmReport => {
    const { pulled, pulledBytes, pushed, pushedBytes, rejected } = shared;
    const parts = [
      want.seeded || harvested ? `${want.seeded} spec results seeded, ${harvested} new` : "",
      ...shareParts(shared),
      failure ? `failed: ${failure}` : "",
    ].filter(Boolean);
    if (parts.length > 0) want.say(`[remote] warm: ${parts.join("; ")}\n`);
    return { seeded: want.seeded, harvested, pulled, pulledBytes, pushed, pushedBytes, rejected, store: want.depot.store };
  });
  return { report, shared: gathered.then(() => share(LAST_SHARE_MS)) };
}
