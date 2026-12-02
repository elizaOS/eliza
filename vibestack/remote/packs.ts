// Spec results shared between boxes. A pack is a framed archive of spec entry
// files stored on the Turbo remote cache under the sha256 of its own bytes.
// Sixteen writer slots per repository and platform class list the packs; a
// reader unions them and imports the packs it lacks, admitting each entry only
// when it decompresses to a well-formed spec result. Box side: Node built-ins only.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, zstdDecompressSync } from "node:zlib";

export interface PackRemote { readonly apiUrl: string; readonly token: string; readonly mode: "rw" | "r" }
/** A published pack: its key, size, entry count and when it was published. */
export interface PackRef { readonly sha256: string; readonly bytes: number; readonly entries: number; readonly at: string }
/**
 * Per repo, per box: packs settled (sha256 -> when: imported, refused, gone, or this box's own once merged or aged out),
 * packs this box published, and "<slug>/<name>" entries not yet published. A published pack settled after its `at` is
 * no longer this box's. exchange() returns the whole of `imported` and `published`: a caller stores them as returned
 * and merges only `fresh`.
 */
export interface Ledger { readonly imported: Readonly<Record<string, string>>; readonly published: readonly PackRef[]; readonly fresh: readonly string[] }
export const emptyLedger: Ledger = { imported: {}, published: [], fresh: [] };
/** One file in a pack: `name` is "<slug>/<entry name>". */
export interface PackEntry { readonly name: string; readonly bytes: Uint8Array }
/** The machine's cache credentials as a box holds them: the box token when the machine has one, else its write token. */
export interface BoxCache { readonly apiUrl: string; readonly token: string; readonly role: "box" | "write" }

export interface Exchanged {
  readonly ledger: Ledger;
  /** Packs imported and their bytes. */
  readonly pulled: number;
  readonly pulledBytes: number;
  /** Packs of results published and their bytes; a merge of packs already published is not counted. */
  readonly pushed: number;
  readonly pushedBytes: number;
  /** Entries refused, plus packs whose bytes did not match their key or did not parse. */
  readonly rejected: number;
}

const MAGIC = Buffer.from("vspack1");
const PACK_BYTES = 32 * 1024 * 1024;
const SLOTS = 16;
const SLOT_REFS = 512;
const SLOT_BYTES = 1024 * 1024;
const SLOT_WRITES = 4;
const SETTLE_MS = 300;
const KEEP_MS = 30 * 24 * 60 * 60_000;
const HOT_MS = 7 * 24 * 60 * 60_000;
const MERGE_AT = 8;
const MERGE_BELOW = [512 * 1024, 4 * 1024 * 1024];
const PUTS_AT_ONCE = 2;
const GETS_AT_ONCE = 6;
const TRIES = 3;
const BACKOFF_MS = 1_000;
const REQUEST_MS = 120_000;
const PROBE_MS = 10_000;
const MAX_ENTRY_TEXT = 256 * 1024 * 1024;
const NAME_BYTES = 255;
const ENTRY_FILE = /^([a-z]{1,32})-(?:[!-.0-~]*-)?[0-9a-f]{24}\.json\.(zst|gz)$/;
const SPEC_CACHE = ".spec-cache";
const SLUG_BYTES = 200;
const SLUG_PARTS = 8;
const SLUG_PART = /^[A-Za-z0-9._@+-]{1,64}$/;
const NEVER_A_PART = new Set([".", "..", "node_modules", ".git"]);
const SHA256 = /^[0-9a-f]{64}$/;
const INCOMING = ".incoming-";
const CLEARS_UP = new Set(["ENOSPC", "EDQUOT", "EIO", "EMFILE", "ENFILE", "ENOMEM", "EROFS"]);

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const u32 = (value: number) => { const out = Buffer.alloc(4); out.writeUInt32BE(value); return out; };
const framed = (name: string, bytes: number) => 8 + Buffer.byteLength(name) + bytes;
const endpoint = (apiUrl: string, target: string) => `${apiUrl.replace(/\/+$/, "")}/v8/artifacts${target}?slug=vibestack`;

/** The archive format: "vspack1", then per entry a u32 name length, the UTF-8 name, a u32 byte length and the bytes. */
export function pack(entries: readonly PackEntry[]): Buffer {
  return Buffer.concat([MAGIC, ...entries.flatMap(({ name, bytes }) => {
    const encoded = Buffer.from(name);
    return [u32(encoded.length), encoded, u32(bytes.length), bytes];
  })]);
}

/** The entries of a pack, in order; throws on anything that is not exactly a pack. */
export function unpack(bytes: Uint8Array): PackEntry[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!buffer.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not a pack");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let at = MAGIC.length;
  const field = (length: number) => {
    if (at + length > buffer.length) throw new Error("truncated pack");
    at += length;
    return buffer.subarray(at - length, at);
  };
  const entries: PackEntry[] = [];
  while (at < buffer.length) {
    const name = decoder.decode(field(field(4).readUInt32BE()));
    entries.push({ name, bytes: field(field(4).readUInt32BE()) });
  }
  return entries;
}

/**
 * The boundary check for an entry file that came from another box: the name is a spec entry's (printable ASCII, at most
 * 255 bytes), the bytes decompress, the first line is JSON whose `stage` is the name's prefix and whose `parts` is an
 * object, and the rest parses as JSON: what cache.ts's reader asks of an entry before it keeps it.
 */
export function admit(name: string, bytes: Uint8Array): boolean {
  const match = name.length <= NAME_BYTES ? ENTRY_FILE.exec(name) : null;
  if (!match) return false;
  try {
    const text = match[2] === "zst" ? zstdDecompressSync(bytes, { maxOutputLength: MAX_ENTRY_TEXT }) : gunzipSync(bytes, { maxOutputLength: MAX_ENTRY_TEXT });
    const end = text.indexOf(10);
    if (end < 0) return false;
    const why: unknown = JSON.parse(text.subarray(0, end).toString("utf8"));
    JSON.parse(text.subarray(end + 1).toString("utf8"));
    return isRecord(why) && why.stage === match[1] && isRecord(why.parts);
  } catch {
    return false;
  }
}

/**
 * Boxes share spec results only within one class: OS release, CPU architecture and the exact Node version the
 * commands run under (`node`, with or without a leading "v"), which is not the box agent's own.
 */
export function platformClass(node: string): string {
  const release = ["/etc/os-release", "/usr/lib/os-release"].map((file) => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } }).find((text) => text !== null) ?? "";
  const field = (key: string) => release.match(new RegExp(`^${key}=["']?([^"'\\n]*)`, "m"))?.[1] ?? "";
  return sha256(["vs-platform-v1", field("ID"), field("VERSION_ID"), process.arch, node.replace(/^v/, "")].join("\0")).slice(0, 16);
}

/** The writer slot a box with this id publishes to. */
export const slotOf = (id: string): number => createHash("sha256").update(id).digest().readUInt32BE(0) % SLOTS;

/** The remote key of one writer slot's index. */
export const slotKey = (repoKey: string, platform: string, slot: number): string =>
  sha256(`vs-spec-slot-v1\0${repoKey}\0${platform}\0${slot}`);

/**
 * Where "<slug>/<name>" belongs in a pool, or null. A slug is a worktree-relative spec cache directory with "/" as
 * "~": at most 8 parts of letters, digits and "._@+-", one of them ".spec-cache", none of them ".", "..",
 * "node_modules" or ".git". Seeding turns a slug back into a directory, so nothing else may name one.
 */
export function poolPath(item: string): { slug: string; name: string } | null {
  const [slug, name, extra] = item.split("/");
  if (slug === undefined || name === undefined || extra !== undefined || slug.length > SLUG_BYTES || name.length > NAME_BYTES || !ENTRY_FILE.test(name)) return null;
  const parts = slug.split("~");
  return parts.length <= SLUG_PARTS && parts.includes(SPEC_CACHE) && parts.every((part) => SLUG_PART.test(part) && !NEVER_A_PART.has(part)) ? { slug, name } : null;
}

/** What a box's copy of turbo-cache.json grants: its box token when it has one, never the write token beside it. */
export function boxCache(home: string): BoxCache | null {
  let cache: unknown;
  try { cache = JSON.parse(fs.readFileSync(path.join(home, ".config", "vibestack", "turbo-cache.json"), "utf8")); } catch { return null; }
  if (!isRecord(cache) || typeof cache.apiUrl !== "string") return null;
  if (typeof cache.boxToken === "string") return { apiUrl: cache.apiUrl, token: cache.boxToken, role: "box" };
  return typeof cache.writeToken === "string" ? { apiUrl: cache.apiUrl, token: cache.writeToken, role: "write" } : null;
}

/** Whether the cache worker turns this token away: true only when /v8/artifacts/status answers 401 or 403, so a worker that cannot be reached refuses nothing. */
export async function refused(cache: Pick<PackRemote, "apiUrl" | "token">): Promise<boolean> {
  try {
    const response = await fetch(endpoint(cache.apiUrl, "/status"), { signal: AbortSignal.timeout(PROBE_MS), headers: { Authorization: `Bearer ${cache.token}` } });
    await response.body?.cancel();
    return response.status === 401 || response.status === 403;
  } catch {
    return false;
  }
}

function isPackRef(value: unknown): value is PackRef {
  return isRecord(value) && typeof value.sha256 === "string" && SHA256.test(value.sha256)
    && Number.isSafeInteger(value.bytes) && (value.bytes as number) > 0 && (value.bytes as number) <= PACK_BYTES
    && Number.isSafeInteger(value.entries) && (value.entries as number) >= 0
    && typeof value.at === "string" && Number.isFinite(Date.parse(value.at));
}

const oldestFirst = (refs: readonly PackRef[]) => [...refs].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.sha256 < b.sha256 ? -1 : 1));

/** A slot's packs, the newest SLOT_REFS of them; [] for a body that is not a slot. */
function parseSlot(body: Buffer): PackRef[] {
  try {
    const slot: unknown = JSON.parse(body.toString("utf8"));
    return isRecord(slot) && slot.v === 1 && Array.isArray(slot.packs)
      ? oldestFirst(slot.packs.filter(isPackRef).map(({ sha256, bytes, entries, at }) => ({ sha256, bytes, entries, at }))).slice(-SLOT_REFS) : [];
  } catch {
    return [];
  }
}

/** Every listed pack once, younger than KEEP_MS, oldest first. */
function union(lists: readonly (readonly PackRef[])[], now: number): PackRef[] {
  const byKey = new Map<string, PackRef>();
  for (const ref of lists.flat()) if (!byKey.has(ref.sha256) && now - Date.parse(ref.at) < KEEP_MS) byKey.set(ref.sha256, ref);
  return oldestFirst([...byKey.values()]);
}

async function each<T>(items: readonly T[], width: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) await work(items[next++]!);
  }));
}

/** One exchange's requests: none starts once `halted` says why (the deadline passed, or the worker turned the token away). */
interface Round {
  readonly remote: PackRemote;
  readonly deadline: number;
  readonly failures: string[];
  halted: string | null;
}

interface Reply { readonly status: number; readonly body: Buffer }

const over = (round: Round) => {
  if (Date.now() >= round.deadline) round.halted ??= "stopped at its deadline, the next round goes on";
  return round.halted !== null;
};
const pause = (round: Round, ms: number) => sleep(Math.max(0, Math.min(ms, round.deadline - Date.now())));

/**
 * One Turbo v8 request, retried on a 5xx or a network failure and cut off at the round's deadline. Null when it did
 * not happen (every try failed, or the round is halted); status 413 for an answer longer than `limit`.
 */
async function send(round: Round, method: "GET" | "PUT" | "POST", target: string, body?: Uint8Array | string, limit = PACK_BYTES): Promise<Reply | null> {
  let why = "";
  for (let attempt = 0; attempt < TRIES; attempt++) {
    if (attempt > 0) await pause(round, BACKOFF_MS * 2 ** (attempt - 1));
    if (over(round)) return null;
    try {
      const response = await fetch(endpoint(round.remote.apiUrl, target), {
        method, signal: AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(REQUEST_MS, round.deadline - Date.now())))),
        headers: { Authorization: `Bearer ${round.remote.token}`, ...body === undefined ? {} : { "Content-Type": typeof body === "string" ? "application/json" : "application/octet-stream" } },
        ...body === undefined ? {} : { body: typeof body === "string" ? body : new Uint8Array(body) },
      });
      if (Number(response.headers.get("content-length") ?? 0) > limit) {
        await response.body?.cancel();
        return { status: 413, body: Buffer.alloc(0) };
      }
      const reply = { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
      if (reply.status === 401 || reply.status === 403) {
        round.halted ??= `the cache turned this box's token away (HTTP ${reply.status})`;
        return null;
      }
      if (reply.status < 500) return reply;
      why = `HTTP ${reply.status}`;
    } catch (error) {
      why = (error as Error).message;
    }
  }
  if (!over(round)) round.failures.push(`${method} ${why}`);
  return null;
}

/** Packs `fresh` from the pool and PUTs each pack; returns the published refs and the items still to publish. */
async function publish(round: Round, pool: string, fresh: readonly string[]): Promise<{ refs: PackRef[]; left: string[] }> {
  const batches: { items: string[]; size: number }[] = [];
  for (const item of fresh) {
    const where = poolPath(item);
    let bytes: number;
    try { bytes = where ? fs.statSync(path.join(pool, where.slug, where.name)).size : -1; } catch { continue; }
    const size = framed(item, bytes);
    if (bytes < 0 || MAGIC.length + size > PACK_BYTES) continue;
    const last = batches.at(-1);
    if (last && last.size + size <= PACK_BYTES) { last.items.push(item); last.size += size; }
    else batches.push({ items: [item], size: MAGIC.length + size });
  }
  const refs: PackRef[] = [], left: string[] = [];
  await each(batches, PUTS_AT_ONCE, async ({ items }) => {
    if (over(round)) { left.push(...items); return; }
    const entries = items.flatMap((name) => { try { return [{ name, bytes: fs.readFileSync(path.join(pool, name)) }]; } catch { return []; } });
    if (entries.length === 0) return;
    const ref = await store(round, entries);
    if (ref) refs.push(ref);
    else left.push(...entries.map(({ name }) => name));
  });
  return { refs, left };
}

/** PUTs `entries` as one pack under the sha256 of its bytes; null when the store did not take it. */
async function store(round: Round, entries: readonly PackEntry[]): Promise<PackRef | null> {
  const bytes = pack(entries), key = sha256(bytes);
  const reply = await send(round, "PUT", `/${key}`, bytes);
  if (reply?.status === 200) return { sha256: key, bytes: bytes.length, entries: entries.length, at: new Date().toISOString() };
  if (reply) round.failures.push(`PUT HTTP ${reply.status}`);
  return null;
}

type Fetched = { readonly kind: "entries"; readonly entries: PackEntry[]; readonly bytes: number } | { readonly kind: "gone" | "bad" };

/** A pack's entries; "gone" when the store has none under that key, "bad" when its bytes are not that key's pack, null when it could not be read now. */
async function fetchPack(round: Round, ref: PackRef): Promise<Fetched | null> {
  const reply = await send(round, "GET", `/${ref.sha256}`);
  if (!reply) return null;
  if (reply.status === 404) return { kind: "gone" };
  if (reply.status === 413) return { kind: "bad" };
  if (reply.status !== 200) { round.failures.push(`GET HTTP ${reply.status}`); return null; }
  try {
    if (sha256(reply.body) !== ref.sha256) return { kind: "bad" };
    return { kind: "entries", entries: unpack(reply.body), bytes: reply.body.length };
  } catch {
    return { kind: "bad" };
  }
}

/** Reads this box's own packs back: the entries of those the store still has, and the refs that were read or are gone for good. */
async function recall(round: Round, refs: readonly PackRef[]): Promise<{ entries: PackEntry[]; settled: PackRef[] }> {
  const entries: PackEntry[] = [], settled: PackRef[] = [];
  await each(refs, GETS_AT_ONCE, async (ref) => {
    const fetched = await fetchPack(round, ref);
    if (!fetched) return;
    settled.push(ref);
    if (fetched.kind === "entries") entries.push(...fetched.entries);
  });
  return { entries, settled };
}

/** The oldest MERGE_AT of this box's packs in one small size class, once a class holds that many: merged, the slot lists one pack in their place. */
function mergeable(published: readonly PackRef[]): PackRef[] {
  for (const [tier, below] of MERGE_BELOW.entries()) {
    const small = published.filter((ref) => ref.bytes < below && ref.bytes >= (MERGE_BELOW[tier - 1] ?? 0));
    if (small.length >= MERGE_AT) return small.slice(0, MERGE_AT);
  }
  return [];
}

const usedSince = (file: string, since: number) => { try { return fs.statSync(file).mtimeMs >= since; } catch { return false; } };

/** Each slot's packs: [] when the slot does not exist or is not a slot, null when it could not be read. */
async function readSlots(round: Round, keys: readonly string[]): Promise<(PackRef[] | null)[] | null> {
  const query = await send(round, "POST", "", JSON.stringify({ hashes: keys }));
  if (!query || query.status !== 200) {
    if (query) round.failures.push(`POST HTTP ${query.status}`);
    return null;
  }
  let found: unknown;
  try { found = JSON.parse(query.body.toString("utf8")); } catch { found = null; }
  if (!isRecord(found)) { round.failures.push("POST answered no JSON object"); return null; }
  const slots: (PackRef[] | null)[] = keys.map(() => []);
  await each(keys.map((key, slot) => ({ key, slot })).filter(({ key }) => isRecord(found[key])), GETS_AT_ONCE, async ({ key, slot }) => {
    const reply = await send(round, "GET", `/${key}`, undefined, SLOT_BYTES);
    slots[slot] = reply?.status === 200 ? parseSlot(reply.body) : reply?.status === 404 || reply?.status === 413 ? [] : null;
  });
  return slots;
}

/**
 * Writes this box's slot as the newest SLOT_REFS of what it holds and `mine`, without `retired`, until a read after
 * the write shows exactly that: a box writing the same slot in the same moment replaces it, and each then writes
 * the union again after a random wait.
 */
async function list(round: Round, key: string, listed: readonly PackRef[], mine: readonly PackRef[], retired: ReadonlySet<string>, now: number): Promise<void> {
  let held = listed;
  for (let write = 0; write < SLOT_WRITES; write++) {
    const packs = union([mine, held.filter((ref) => !retired.has(ref.sha256))], now).slice(-SLOT_REFS);
    const there = new Set(held.map((ref) => ref.sha256));
    if (packs.length === held.length && packs.every((ref) => there.has(ref.sha256))) return;
    if (write > 0) await pause(round, SETTLE_MS * 2 ** write * Math.random());
    const put = await send(round, "PUT", `/${key}`, Buffer.from(JSON.stringify({ v: 1, packs })));
    if (put?.status !== 200) {
      if (put) round.failures.push(`PUT HTTP ${put.status}`);
      return;
    }
    await pause(round, SETTLE_MS * (0.5 + Math.random()));
    const read = await send(round, "GET", `/${key}`, undefined, SLOT_BYTES);
    if (read?.status !== 200) return;
    held = parseSlot(read.body);
  }
  round.failures.push(`another box kept replacing this box's slot through ${SLOT_WRITES} writes`);
}

/** Links `bytes` into <pool>/<slug>/<name> through a scratch file; false when that name is already there. */
function place(pool: string, scratch: string, slug: string, name: string, bytes: Uint8Array): boolean {
  const target = path.join(pool, slug, name);
  if (fs.existsSync(target)) return false;
  const staged = path.join(scratch, name);
  fs.writeFileSync(staged, bytes);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.linkSync(staged, target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

const mb = (bytes: number) => (bytes / 1e6).toFixed(1);

/**
 * One round with the shared store for one repository. Mode "rw": republish the entries still in use of this box's
 * packs that aged out, publish `fresh` as packs, merge this box's small packs once there are eight of a size, and
 * list the result in this box's slot. Both modes: import the packs this box lacks into `pool`; mode "r" publishes
 * nothing and returns no `fresh`. Never throws: a refused entry or pack counts as rejected, a failed request leaves
 * its work for the next round, and anything notable is one "[remote]" line through `say`. Past `deadline` (epoch
 * ms) no request starts and those in flight are cut off, so a caller waiting on an exit is held no longer.
 */
export async function exchange(
  remote: PackRemote, repo: { readonly key: string; readonly platformClass: string; readonly pool: string }, ledger: Ledger, say: (line: string) => void, deadline?: number,
): Promise<Exchanged> {
  const own = slotOf(process.env.BOAT_ID || os.hostname());
  const round: Round = { remote, deadline: deadline ?? Infinity, failures: [], halted: null };
  const now = Date.now();
  const aged = (ref: PackRef) => now - Date.parse(ref.at) >= KEEP_MS;
  const imported: Record<string, string> = Object.fromEntries(Object.entries(ledger.imported).filter(([, at]) => now - Date.parse(at) < KEEP_MS));
  const settle = (refs: readonly PackRef[]) => { for (const ref of refs) imported[ref.sha256] = new Date().toISOString(); };
  const settledSince = (ref: PackRef) => Date.parse(imported[ref.sha256] ?? "") >= Date.parse(ref.at);
  const owned = new Map(ledger.published.filter((ref) => !settledSince(ref)).map((ref) => [ref.sha256, ref]));
  let published = oldestFirst([...owned.values()]).filter((ref) => remote.mode === "rw" || !aged(ref));
  let fresh = remote.mode === "rw" ? [...new Set(ledger.fresh)] : [];
  const retired = new Set<string>();
  let pushed = 0, pushedBytes = 0, pulled = 0, pulledBytes = 0, landed = 0, rejected = 0, merged = 0;
  let scratch: string | null = null;
  if (now >= round.deadline) return { ledger: { imported, published, fresh }, pulled, pulledBytes, pushed, pushedBytes, rejected };
  try {
    if (remote.mode === "rw") {
      const old = published.filter(aged);
      if (old.length > 0) {
        const { entries, settled } = await recall(round, old);
        const hot = entries.map(({ name }) => name).filter((name) => poolPath(name) !== null && usedSince(path.join(repo.pool, name), now - HOT_MS));
        fresh = [...new Set([...fresh, ...hot])];
        settle(settled);
        for (const ref of settled) retired.add(ref.sha256);
        published = published.filter((ref) => !settled.includes(ref));
      }
      if (fresh.length > 0) {
        const done = await publish(round, repo.pool, fresh);
        published = oldestFirst([...published, ...done.refs.filter((ref) => !published.some((held) => held.sha256 === ref.sha256))]);
        fresh = done.left;
        pushed = done.refs.length;
        pushedBytes = done.refs.reduce((sum, ref) => sum + ref.bytes, 0);
      }
      const small = mergeable(published.filter((ref) => !aged(ref)));
      if (small.length > 0 && !over(round)) {
        const { entries, settled } = await recall(round, small);
        const byName = new Map(entries.map((entry) => [entry.name, entry]));
        const whole = settled.length === small.length && byName.size > 0
          ? await store(round, [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) : null;
        if (whole || settled.length === small.length && byName.size === 0) {
          const gone = small.filter((ref) => ref.sha256 !== whole?.sha256);
          settle(gone);
          for (const ref of gone) retired.add(ref.sha256);
          published = oldestFirst([...published.filter((ref) => !small.includes(ref) && ref.sha256 !== whole?.sha256), ...whole ? [whole] : []]);
          merged = whole ? gone.length : 0;
        }
      }
    }
    const keys = Array.from({ length: SLOTS }, (_, slot) => slotKey(repo.key, repo.platformClass, slot));
    const slots = await readSlots(round, keys);
    if (slots) {
      const listed = slots[own];
      if (remote.mode === "rw" && listed) await list(round, keys[own]!, listed, published, retired, now);
      const mine = new Set(published.map((ref) => ref.sha256));
      const wanted = union(slots.filter((slot): slot is PackRef[] => slot !== null), now).filter((ref) => !mine.has(ref.sha256) && !(ref.sha256 in imported)).reverse();
      if (wanted.length > 0 && !over(round)) {
        fs.mkdirSync(repo.pool, { recursive: true });
        const incoming = scratch = fs.mkdtempSync(path.join(repo.pool, INCOMING));
        await each(wanted, GETS_AT_ONCE, async (ref) => {
          const fetched = await fetchPack(round, ref);
          if (!fetched) return;
          if (fetched.kind !== "entries") {
            if (fetched.kind === "bad") rejected++;
            settle([ref]);
            return;
          }
          let unplaced: string | null = null;
          for (const entry of fetched.entries) {
            const where = poolPath(entry.name);
            if (!where || !admit(where.name, entry.bytes)) { rejected++; continue; }
            try {
              if (place(repo.pool, incoming, where.slug, where.name, entry.bytes)) landed++;
            } catch (error) {
              if (CLEARS_UP.has((error as NodeJS.ErrnoException).code ?? "")) { unplaced = (error as Error).message; break; }
              rejected++;
            }
          }
          if (unplaced !== null) { round.failures.push(`unpacking: ${unplaced}`); return; }
          settle([ref]);
          pulled++;
          pulledBytes += fetched.bytes;
        });
      }
    }
  } catch (error) {
    round.failures.push((error as Error).message);
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
  const parts = [
    pulled > 0 ? `pulled ${pulled} pack(s) (${mb(pulledBytes)} MB, ${landed} new results)` : "",
    pushed > 0 ? `pushed ${pushed} pack(s) (${mb(pushedBytes)} MB)` : "",
    merged > 0 ? `merged ${merged} small packs into one` : "",
    rejected > 0 ? `${rejected} rejected` : "",
    round.failures.length > 0 ? `${round.failures.length} request(s) failed (${round.failures[0]}); the next round retries` : "",
    round.halted ?? "",
  ].filter(Boolean);
  if (parts.length > 0) say(`[remote] shared spec results: ${parts.join("; ")}\n`);
  return { ledger: { imported, published, fresh }, pulled, pulledBytes, pushed, pushedBytes, rejected };
}
