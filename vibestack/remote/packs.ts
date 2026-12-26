// Spec results shared between boxes. A pack is a framed archive of spec entry
// files stored on the Turbo remote cache under the sha256 of its own bytes.
// Sixteen writer slots per repository, platform class and entry format list
// the packs; a reader unions the slots of the formats its worktrees read and
// imports the packs it lacks, admitting each entry only when it decompresses
// to a well-formed spec result of that format. Box side: Node built-ins only.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, zstdDecompressSync } from "node:zlib";

export interface PackRemote { readonly apiUrl: string; readonly token: string; readonly mode: "rw" | "r"; readonly slug?: string }
/** A published pack: its key, size, entry count and when it was published. */
export interface PackRef { readonly sha256: string; readonly bytes: number; readonly entries: number; readonly at: string }
/**
 * How a spec entry file holds its result, by the cache.ts that wrote it: "keyed" is a line of JSON saying how it was
 * keyed and then the JSON of the result; "plain" is the JSON of the result alone, which older checkouts still write.
 * A reader of one deletes an entry of the other, so they are never mixed in a pack or a slot.
 */
export type EntryFormat = "keyed" | "plain";
export const ENTRY_FORMATS: readonly EntryFormat[] = ["keyed", "plain"];
/** A pack this box published, and the format of every entry in it. */
export interface Published extends PackRef { readonly format: EntryFormat }
/**
 * Per repo, per box: the box it belongs to, packs settled (sha256 -> when: imported, refused, gone, or this box's own
 * once merged or aged out), packs this box published, "<slug>/<name>" entries not yet published, and per slug the
 * format its worktrees last wrote. A published pack settled after its `at` is no longer this box's, and a ledger of
 * another `box` (the image this box was made from) owns none. exchange() returns the whole of `box`, `imported` and
 * `published`: a caller stores them as returned and merges only `fresh`; `reads` is the caller's.
 */
export interface Ledger {
  readonly box: string;
  readonly imported: Readonly<Record<string, string>>;
  readonly published: readonly Published[];
  readonly fresh: readonly string[];
  readonly reads: Readonly<Record<string, EntryFormat>>;
}
export const emptyLedger: Ledger = { box: "", imported: {}, published: [], fresh: [], reads: {} };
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
  /** Entries refused, coming in or going out, plus packs whose bytes did not match their key or did not parse. */
  readonly rejected: number;
  /** Entries the pulled packs added to the pool. */
  readonly landed: number;
  /** Small packs of this box replaced by one. */
  readonly merged: number;
  /** Why the round did less than it could (a failed request, a refused token, its deadline), or null. */
  readonly trouble: string | null;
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
const GETS_AT_ONCE = 6;
/** Packs held in memory at once while importing: each is up to PACK_BYTES. */
const PACKS_AT_ONCE = 2;
const TRIES = 3;
const BACKOFF_MS = 1_000;
const REQUEST_MS = 120_000;
const PROBE_MS = 10_000;
const MAX_ENTRY_TEXT = 256 * 1024 * 1024;
/** A result longer than this is checked by its ends alone: parsing it would hold several times its size in the owner. */
const PARSED_TEXT = 16 * 1024 * 1024;
const WHY_TEXT = 1024 * 1024;
const NAME_BYTES = 255;
const ENTRY_FILE = /^([a-z]{1,32})-(?:[!-.0-~]*-)?[0-9a-f]{24}\.json\.(zst|gz)$/;
const SPEC_CACHE = ".spec-cache";
const SLUG_BYTES = 200;
const SLUG_PARTS = 8;
const SLUG_PART = /^[A-Za-z0-9._@+-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const INCOMING = ".incoming-";
const CLEARS_UP = new Set(["ENOSPC", "EDQUOT", "EIO", "EMFILE", "ENFILE", "ENOMEM", "EROFS"]);

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Lets the owner's other work (its client's link, its timers) run between two entries. */
const breathe = () => new Promise((resolve) => setImmediate(resolve));
const u32 = (value: number) => { const out = Buffer.alloc(4); out.writeUInt32BE(value); return out; };
const framed = (name: string, bytes: number) => 8 + Buffer.byteLength(name) + bytes;
const endpoint = (apiUrl: string, target: string, slug = "vibestack") => `${apiUrl.replace(/\/+$/, "")}/v8/artifacts${target}?slug=${encodeURIComponent(slug)}`;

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

const isAsciiSpace = (byte: number) => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;

function isJson(text: Buffer): boolean {
  if (text.length <= PARSED_TEXT) { JSON.parse(text.toString("utf8")); return true; }
  let start = 0;
  let end = text.length - 1;
  while (start <= end && isAsciiSpace(text[start]!)) start++;
  while (end >= start && isAsciiSpace(text[end]!)) end--;
  if (start >= end) return false;
  const first = text[start], last = text[end];
  return (first === 123 && last === 125) || (first === 91 && last === 93);
}

function isWhy(line: Buffer, stage: string): boolean {
  if (line.length > WHY_TEXT) return false;
  try {
    const why: unknown = JSON.parse(line.toString("utf8"));
    return isRecord(why) && why.stage === stage && isRecord(why.parts);
  } catch {
    return false;
  }
}

/**
 * The format of an entry file, or null for anything a cache.ts would delete on read: the name is a spec entry's
 * (printable ASCII, at most 255 bytes) and the bytes decompress, to a first line of JSON whose `stage` is the name's
 * prefix and whose `parts` is an object followed by JSON ("keyed"), or to one JSON value ("plain"). A result past
 * 16 MiB is not parsed: it must open and close as an object or an array, and decompressing it whole has already
 * shown it was not cut short.
 */
export function entryFormat(name: string, bytes: Uint8Array): EntryFormat | null {
  const match = name.length <= NAME_BYTES ? ENTRY_FILE.exec(name) : null;
  if (!match) return null;
  try {
    const text = match[2] === "zst" ? zstdDecompressSync(bytes, { maxOutputLength: MAX_ENTRY_TEXT }) : gunzipSync(bytes, { maxOutputLength: MAX_ENTRY_TEXT });
    const end = text.indexOf(10);
    if (end >= 0 && isWhy(text.subarray(0, end), match[1]!)) return isJson(text.subarray(end + 1)) ? "keyed" : null;
    return isJson(text) ? "plain" : null;
  } catch {
    return null;
  }
}

/** The boundary check for an entry file that came from another box, or goes to one: it is what a cache.ts reading `format` keeps. */
export const admit = (name: string, bytes: Uint8Array, format: EntryFormat): boolean => entryFormat(name, bytes) === format;

/**
 * Boxes share spec results only within one class: OS release, CPU architecture and the exact Node version the
 * commands run under (`node`, with or without a leading "v"), which is not the box agent's own.
 */
export function platformClass(node: string): string {
  const release = ["/etc/os-release", "/usr/lib/os-release"].map((file) => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } }).find((text) => text !== null) ?? "";
  const field = (key: string) => release.match(new RegExp(`^${key}=["']?([^"'\\n]*)`, "m"))?.[1] ?? "";
  return sha256(["vs-platform-v1", field("ID"), field("VERSION_ID"), process.arch, node.replace(/^v/, "")].join("\0")).slice(0, 16);
}

/** What names this box among the boxes of its machine: boat's id for the sandbox, else the host's name. */
export const boxId = (): string => process.env.BOAT_ID || os.hostname();

/** The writer slot a box with this id publishes to. */
export const slotOf = (id: string): number => createHash("sha256").update(id).digest().readUInt32BE(0) % SLOTS;

/** The remote key of one writer slot's index: the packs of one entry format. */
export const slotKey = (repoKey: string, platform: string, format: EntryFormat, slot: number): string =>
  sha256(`vs-spec-slot-v2\0${repoKey}\0${platform}\0${format}\0${slot}`);

/** Whether a directory name may lie on the way to a spec cache directory: never node_modules, and nothing hidden but `.spec-cache` itself. */
export const specPathPart = (part: string): boolean => part === SPEC_CACHE || (part !== "node_modules" && !part.startsWith("."));

/**
 * Where "<slug>/<name>" belongs in a pool, or null. A slug is a worktree-relative spec cache directory with "/" as
 * "~": at most 8 parts of letters, digits and "._@+-", one of them ".spec-cache", none of them "node_modules" or
 * another hidden name (".", "..", ".git", ".cache"). Seeding turns a slug back into a directory, so nothing else may name one.
 */
export function poolPath(item: string): { slug: string; name: string } | null {
  const [slug, name, extra] = item.split("/");
  if (slug === undefined || name === undefined || extra !== undefined || slug.length > SLUG_BYTES || name.length > NAME_BYTES || !ENTRY_FILE.test(name)) return null;
  const parts = slug.split("~");
  return parts.length <= SLUG_PARTS && parts.includes(SPEC_CACHE) && parts.every((part) => SLUG_PART.test(part) && specPathPart(part)) ? { slug, name } : null;
}

/** What a box's copy of turbo-cache.json grants: its box token when it has one, never the write token beside it. */
export function boxCache(home: string): BoxCache | null {
  let cache: unknown;
  // eslint-disable-next-line no-control-regex -- the class deliberately strips C0/C1 controls and invisible format characters
  try { cache = JSON.parse(fs.readFileSync(path.join(home, ".config", "vibestack", "turbo-cache.json"), "utf8").replace(/^[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]+/gu, "").trim()); } catch { return null; }
  if (!isRecord(cache) || typeof cache.apiUrl !== "string") return null;
  // eslint-disable-next-line no-control-regex -- the class deliberately strips C0/C1 controls and invisible format characters
  const apiUrl = cache.apiUrl.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim().replace(/\/+$/, "");
  if (!apiUrl) return null;
  // eslint-disable-next-line no-control-regex -- the class deliberately strips C0/C1 controls and invisible format characters
  const tokenText = (token: unknown): string => typeof token === "string" ? token.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim() : "";
  const boxToken = tokenText(cache.boxToken);
  if (boxToken) return { apiUrl, token: boxToken, role: "box" };
  const writeToken = tokenText(cache.writeToken);
  return writeToken ? { apiUrl, token: writeToken, role: "write" } : null;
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

const oldestFirst = <R extends PackRef>(refs: readonly R[]): R[] => [...refs].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.sha256 < b.sha256 ? -1 : 1));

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
async function readBoundedBody(response: Response, limit: number): Promise<Buffer | null> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) {
    const body = Buffer.from(await response.arrayBuffer());
    return body.length > limit ? null : body;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

async function send(round: Round, method: "GET" | "PUT" | "POST", target: string, body?: Uint8Array | string, limit = PACK_BYTES): Promise<Reply | null> {
  let why = "";
  for (let attempt = 0; attempt < TRIES; attempt++) {
    if (attempt > 0) await pause(round, BACKOFF_MS * 2 ** (attempt - 1));
    if (over(round)) return null;
    try {
      const response = await fetch(endpoint(round.remote.apiUrl, target, round.remote.slug), {
        method, signal: AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(REQUEST_MS, round.deadline - Date.now())))),
        headers: { Authorization: `Bearer ${round.remote.token}`, ...body === undefined ? {} : { "Content-Type": typeof body === "string" ? "application/json" : "application/octet-stream" } },
        ...body === undefined ? {} : { body: typeof body === "string" ? body : new Uint8Array(body) },
      });
      const bytes = await readBoundedBody(response, limit);
      if (bytes === null) return { status: 413, body: Buffer.alloc(0) };
      const reply = { status: response.status, body: bytes };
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

/**
 * Packs `fresh` from the pool, one pack per format at a time, and PUTs each: an entry no cache.ts would keep is
 * dropped and counted, one that is gone or too large for a pack is dropped. Returns the published refs, the items
 * still to publish and the count refused.
 */
async function publish(round: Round, pool: string, fresh: readonly string[]): Promise<{ refs: Published[]; left: string[]; refused: number }> {
  const refs: Published[] = [], left: string[] = [];
  const open = new Map<EntryFormat, { entries: PackEntry[]; size: number }>();
  let refused = 0;
  const close = async (format: EntryFormat) => {
    const batch = open.get(format);
    open.delete(format);
    if (!batch) return;
    const ref = over(round) ? null : await store(round, batch.entries);
    if (ref) refs.push({ ...ref, format });
    else left.push(...batch.entries.map(({ name }) => name));
  };
  for (const [at, item] of fresh.entries()) {
    if (over(round)) { left.push(...fresh.slice(at)); break; }
    const where = poolPath(item);
    if (!where) continue;
    let bytes: Buffer;
    try { bytes = fs.readFileSync(path.join(pool, where.slug, where.name)); } catch { continue; }
    const size = framed(item, bytes.length);
    if (MAGIC.length + size > PACK_BYTES) continue;
    const format = entryFormat(where.name, bytes);
    await breathe();
    if (!format) { refused++; continue; }
    if ((open.get(format)?.size ?? 0) + size > PACK_BYTES) await close(format);
    const batch = open.get(format) ?? { entries: [], size: MAGIC.length };
    batch.entries.push({ name: item, bytes });
    batch.size += size;
    open.set(format, batch);
  }
  for (const format of ENTRY_FORMATS) await close(format);
  return { refs, left, refused };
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

/** Reads this box's own packs back, two at a time: hands the entries of each the store still has to `take` in `refs` order, and returns the refs that were read or are gone for good. */
async function recall<R extends PackRef>(round: Round, refs: readonly R[], take: (entries: readonly PackEntry[]) => void): Promise<R[]> {
  const results = new Array<Fetched | null>(refs.length).fill(null);
  await each(refs.map((ref, index) => ({ ref, index })), PACKS_AT_ONCE, async ({ ref, index }) => {
    results[index] = await fetchPack(round, ref);
  });
  const settled: R[] = [];
  for (let i = 0; i < refs.length; i++) {
    const fetched = results[i];
    if (!fetched) continue;
    settled.push(refs[i]!);
    if (fetched.kind === "entries") take(fetched.entries);
  }
  return settled;
}

/** The oldest MERGE_AT of this box's packs in one small size class, once a class holds that many: merged, the slot lists one pack in their place. */
function mergeable<R extends PackRef>(published: readonly R[]): R[] {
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

/** What rounds with the shared store did, as the parts of one line; [] when they did nothing worth a line. */
export function shareParts(did: Pick<Exchanged, "pulled" | "pulledBytes" | "landed" | "pushed" | "pushedBytes" | "merged" | "rejected" | "trouble">): string[] {
  return [
    did.pulled > 0 ? `pulled ${did.pulled} pack(s) (${mb(did.pulledBytes)} MB, ${did.landed} new results)` : "",
    did.pushed > 0 ? `pushed ${did.pushed} pack(s) (${mb(did.pushedBytes)} MB)` : "",
    did.merged > 0 ? `merged ${did.merged} small packs into one` : "",
    did.rejected > 0 ? `${did.rejected} rejected` : "",
    did.trouble ?? "",
  ].filter(Boolean);
}

/**
 * One round with the shared store for one repository. Both modes: import the packs this box lacks, of the formats
 * its worktrees read (every format while none is known), into `pool`; an entry for a slug that reads another format
 * is left out. Mode "rw", after that: republish the entries still in use of this box's packs that aged out, publish
 * `fresh` as packs per format without the entries the imported packs already hold, merge this box's small packs
 * once there are eight of a size, and list the result in this box's slot of each format. Mode "r" publishes nothing
 * and returns no `fresh`. A ledger of another box hands over what it settled and nothing it published. Never throws
 * and prints nothing: a refused entry or pack counts as rejected, a failed request leaves its work for the next
 * round, and what went wrong is `trouble`. Past `deadline` (epoch ms) no request starts and those in flight are cut
 * off, so a caller waiting on an exit is held no longer.
 */
export async function exchange(
  remote: PackRemote, repo: { readonly key: string; readonly platformClass: string; readonly pool: string }, ledger: Ledger, deadline?: number,
): Promise<Exchanged> {
  const box = boxId();
  const own = slotOf(box);
  const round: Round = { remote, deadline: deadline ?? Infinity, failures: [], halted: null };
  const now = Date.now();
  const aged = (ref: PackRef) => now - Date.parse(ref.at) >= KEEP_MS;
  const imported: Record<string, string> = Object.fromEntries(Object.entries(ledger.imported).filter(([, at]) => now - Date.parse(at) < KEEP_MS));
  const settle = (refs: readonly PackRef[]) => { for (const ref of refs) imported[ref.sha256] = new Date().toISOString(); };
  const settledSince = (ref: PackRef) => Date.parse(imported[ref.sha256] ?? "") >= Date.parse(ref.at);
  if (ledger.box !== box) settle(ledger.published);
  let published = oldestFirst(ledger.published.filter((ref) => !settledSince(ref))).filter((ref) => remote.mode === "rw" || !aged(ref));
  let fresh = remote.mode === "rw" ? [...new Set(ledger.fresh)] : [];
  const retired = new Set<string>();
  let pushed = 0, pushedBytes = 0, pulled = 0, pulledBytes = 0, landed = 0, rejected = 0, merged = 0;
  let scratch: string | null = null;
  const result = (): Exchanged => ({
    ledger: { box, imported, published, fresh, reads: ledger.reads }, pulled, pulledBytes, pushed, pushedBytes, rejected, landed, merged,
    trouble: round.failures.length > 0 ? `${round.failures.length} request(s) failed (${round.failures[0]}); the next round retries` : round.halted,
  });
  if (now >= round.deadline) return result();
  try {
    const keys = ENTRY_FORMATS.flatMap((format) => Array.from({ length: SLOTS }, (_, slot) => ({ format, slot, key: slotKey(repo.key, repo.platformClass, format, slot) })));
    const slots = await readSlots(round, keys.map(({ key }) => key));
    if (slots) {
      const listedIn = (format: EntryFormat) => keys.flatMap((key, at) => (key.format === format ? [slots[at]!] : []));
      const written = new Set(Object.values(ledger.reads));
      const reading = written.size > 0 ? ENTRY_FORMATS.filter((format) => written.has(format)) : ENTRY_FORMATS;
      const mine = new Set(published.map((ref) => ref.sha256));
      const wanted = reading
        .flatMap((format) => union(listedIn(format).filter((slot) => slot !== null), now).map((ref) => ({ ref, format })))
        .filter(({ ref }) => !mine.has(ref.sha256) && !(ref.sha256 in imported))
        .sort((a, b) => Date.parse(b.ref.at) - Date.parse(a.ref.at));
      const elsewhere = new Set<string>();
      if (wanted.length > 0 && !over(round)) {
        fs.mkdirSync(repo.pool, { recursive: true });
        const incoming = scratch = fs.mkdtempSync(path.join(repo.pool, INCOMING));
        await each(wanted, PACKS_AT_ONCE, async ({ ref, format }) => {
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
            if (where && (ledger.reads[where.slug] ?? format) !== format) continue;
            await breathe();
            if (!where || !admit(where.name, entry.bytes, format)) { rejected++; continue; }
            try {
              if (place(repo.pool, incoming, where.slug, where.name, entry.bytes)) landed++;
              elsewhere.add(entry.name);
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
      if (remote.mode === "rw") {
        fresh = fresh.filter((item) => !elsewhere.has(item));
        const old = published.filter(aged);
        if (old.length > 0 && !over(round)) {
          const hot = new Set<string>();
          const settled = await recall(round, old, (entries) => {
            for (const { name } of entries) if (poolPath(name) !== null && usedSince(path.join(repo.pool, name), now - HOT_MS)) hot.add(name);
          });
          fresh = [...new Set([...fresh, ...hot])];
          settle(settled);
          for (const ref of settled) retired.add(ref.sha256);
          published = published.filter((ref) => !settled.includes(ref));
        }
        if (fresh.length > 0) {
          const done = await publish(round, repo.pool, fresh);
          published = oldestFirst([...published, ...done.refs.filter((ref) => !published.some((held) => held.sha256 === ref.sha256))]);
          fresh = done.left;
          rejected += done.refused;
          pushed = done.refs.length;
          pushedBytes = done.refs.reduce((sum, ref) => sum + ref.bytes, 0);
        }
        for (const format of ENTRY_FORMATS) {
          const small = mergeable(published.filter((ref) => ref.format === format && !aged(ref)));
          if (small.length > 0 && !over(round)) {
            const byName = new Map<string, PackEntry>();
            const settled = await recall(round, small, (entries) => { for (const entry of entries) byName.set(entry.name, entry); });
            const whole = settled.length === small.length && byName.size > 0
              ? await store(round, [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) : null;
            if (whole || settled.length === small.length && byName.size === 0) {
              const gone = small.filter((ref) => ref.sha256 !== whole?.sha256);
              settle(gone);
              for (const ref of gone) retired.add(ref.sha256);
              published = oldestFirst([...published.filter((ref) => !small.includes(ref) && ref.sha256 !== whole?.sha256), ...whole ? [{ ...whole, format }] : []]);
              merged += whole ? gone.length : 0;
            }
          }
          const at = keys.findIndex((key) => key.format === format && key.slot === own);
          const listed = slots[at];
          if (listed) await list(round, keys[at]!.key, listed, published.filter((ref) => ref.format === format).map(({ sha256, bytes, entries, at }) => ({ sha256, bytes, entries, at })), retired, now);
        }
      }
    }
  } catch (error) {
    round.failures.push((error as Error).message);
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
  return result();
}
