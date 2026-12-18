import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { htmlBindings, type StoryMarkup } from "../../qa/markup.ts";
import path from "node:path";
import type {
  PctPoint,
  ProtoNoteMutationResult,
  PrototypeFile,
  PrototypeNote,
  PrototypesSnapshot,
  PrototypeViewport,
} from "./prototype-types.ts";

const PROTO_DIR = "prototype";
const NOTES_FILE = ".notes.json";
const MAX_NOTES = 200;
const MAX_NOTE_LEN = 2000;
const MAX_SEL_LEN = 160;
const MAX_TXT_LEN = 80;
const MAX_TITLE_LEN = 80;
const TITLE_SCAN_BYTES = 64 * 1024;
export const PROTO_NOTES_MAX_BYTES = 32 * 1024;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export interface PrototypeStamps {
  readonly combined: string;
  readonly filesStamp: string;
  readonly notesStamp: string;
}

export interface PrototypeAsset {
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly isHtml: boolean;
}

export class PrototypeError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "PrototypeError";
    this.status = status;
  }
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function parseProtoFile(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new PrototypeError(400, "invalid prototype file path");
  }
  if (raw.includes("\0") || raw.includes("\\") || raw.startsWith("/") || raw.endsWith("/")) {
    throw new PrototypeError(400, "invalid prototype file path");
  }
  const segments = raw.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === ".." || segment.startsWith(".")) {
      throw new PrototypeError(400, "invalid prototype file path");
    }
  }
  return segments.join("/");
}

function resolveProtoDir(root: string): { protoDir: string; realRoot: string } | undefined {
  const protoDir = path.join(root, PROTO_DIR);
  const stat = fs.lstatSync(protoDir, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) {
    throw new PrototypeError(403, "prototype directory must not be a symlink");
  }
  if (!stat.isDirectory()) {
    throw new PrototypeError(403, "prototype path is not a directory");
  }
  return { protoDir, realRoot: fs.realpathSync(protoDir) };
}

function containFile(realRoot: string, relPosix: string): string {
  const segments = relPosix.split("/");
  let current = realRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    current = path.join(current, segments[i]);
    const dirStat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!dirStat) throw new PrototypeError(404, "prototype file not found");
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new PrototypeError(403, "prototype path is not accessible");
    }
  }
  const candidate = path.join(current, segments[segments.length - 1]);
  const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
  if (!stat) throw new PrototypeError(404, "prototype file not found");
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PrototypeError(403, "prototype file is not accessible");
  }
  const realFile = fs.realpathSync(candidate);
  if (!realFile.startsWith(realRoot + path.sep)) {
    throw new PrototypeError(403, "prototype path escapes prototype/");
  }
  return realFile;
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g, (full, dec, hex, named) => {
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    const lower = String(named).toLowerCase();
    return Object.hasOwn(HTML_ENTITIES, lower) ? HTML_ENTITIES[lower] : full;
  });
}

function readPrefixUtf8(realFile: string, maxBytes: number): string {
  const fd = fs.openSync(realFile, "r");
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function extractTitle(realFile: string, relPosix: string): string {
  const fallback = path.posix.basename(relPosix, path.posix.extname(relPosix));
  try {
    const chunk = readPrefixUtf8(realFile, TITLE_SCAN_BYTES);
    const openMatch = /<title\b[^>]*>/i.exec(chunk);
    if (!openMatch) return fallback;
    const start = openMatch.index + openMatch[0].length;
    const closeRel = chunk.slice(start).search(/<\/title\s*>/i);
    if (closeRel < 0) return fallback;
    const cleaned = Array.from(decodeHtmlEntities(chunk.slice(start, start + closeRel)).replace(/\s+/g, " ").trim()).slice(0, MAX_TITLE_LEN).join("");
    return cleaned || fallback;
  } catch {
    return fallback;
  }
}

interface ScannedFile {
  readonly rel: string;
  readonly real: string;
  readonly stat: fs.BigIntStats;
}

function walkProtoFiles(realRoot: string): ScannedFile[] {
  const found: ScannedFile[] = [];
  const visit = (dir: string, prefix: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stat = fs.lstatSync(full, { bigint: true, throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        const realDir = fs.realpathSync(full);
        if (realDir.startsWith(realRoot + path.sep)) visit(realDir, rel);
      } else if (stat.isFile()) {
        const realFile = fs.realpathSync(full);
        if (realFile.startsWith(realRoot + path.sep)) {
          found.push({ rel, real: realFile, stat });
        }
      }
    }
  };
  visit(realRoot, "");
  found.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return found;
}

/** @throws {never} */
export function makeProtoToken(): string {
  return randomBytes(16).toString("hex");
}

/** @throws {never} */
export function matchesProtoToken(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

const TITLE_CACHE_LIMIT = 256;
const titleCache = new Map<string, { stamp: string; info: Pick<PrototypeFile, "title" | "stories"> }>();

function prototypeInfo(realFile: string, relPosix: string, stat: fs.BigIntStats) {
  const stamp = `${stat.ino}\0${stat.mtimeNs}\0${stat.ctimeNs}\0${stat.size}`;
  const hit = titleCache.get(realFile);
  if (hit && hit.stamp === stamp) return hit.info;
  const title = extractTitle(realFile, relPosix);
  const markup: StoryMarkup = { bindings: [], errors: [] };
  const html = fs.readFileSync(realFile, "utf8");
  if (/data-story/i.test(html)) htmlBindings(relPosix, html, markup);
  const stories = [...new Set(markup.bindings.map((link) => link.id).filter(Boolean))];
  const info = { title, ...(stories.length ? { stories } : {}) };
  if (titleCache.size >= TITLE_CACHE_LIMIT) {
    const oldest = titleCache.keys().next().value;
    if (oldest !== undefined) titleCache.delete(oldest);
  }
  titleCache.set(realFile, { stamp, info });
  return info;
}

function stampsFromScan(realRoot: string, files: readonly ScannedFile[]): PrototypeStamps {
  const filesStamp = shortHash(
    files.map((f) => `${f.rel}\0${f.stat.ino}\0${f.stat.mtimeNs}\0${f.stat.ctimeNs}\0${f.stat.size}`).join("\n"),
  );
  const notesPath = path.join(realRoot, NOTES_FILE);
  const noteStat = fs.lstatSync(notesPath, { bigint: true, throwIfNoEntry: false });
  const notesStamp = !noteStat
    ? "absent"
    : noteStat.isSymbolicLink() || !noteStat.isFile()
      ? "invalid"
      : shortHash(`${noteStat.ino}\0${noteStat.mtimeNs}\0${noteStat.ctimeNs}\0${noteStat.size}`);
  return { combined: shortHash(`${filesStamp}\0${notesStamp}`), filesStamp, notesStamp };
}

export function prototypeStamps(root: string): PrototypeStamps {
  let resolved: { protoDir: string; realRoot: string } | undefined;
  try {
    resolved = resolveProtoDir(root);
  } catch {
    return { combined: "invalid", filesStamp: "invalid", notesStamp: "invalid" };
  }
  if (!resolved) {
    return { combined: "missing", filesStamp: "missing", notesStamp: "missing" };
  }
  return stampsFromScan(resolved.realRoot, walkProtoFiles(resolved.realRoot));
}

function collectProtoDirs(realRoot: string): string[] {
  const dirs: string[] = [realRoot];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      try {
        const realDir = fs.realpathSync(full);
        if (realDir.startsWith(realRoot + path.sep)) {
          dirs.push(realDir);
          walk(realDir);
        }
      } catch {
        continue;
      }
    }
  };
  walk(realRoot);
  return dirs;
}

/** @throws {never} */
export function watchPrototypeTree(root: string, onChange: () => void): { close(): void } {
  const watchers = new Map<string, fs.FSWatcher>();
  let parentWatch: fs.FSWatcher | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let lastStamp = prototypeStamps(root).combined;

  const checkChanged = () => {
    if (closed) return;
    syncWatchers();
    const next = prototypeStamps(root).combined;
    if (next !== lastStamp) {
      lastStamp = next;
      onChange();
    }
  };

  const closeDirWatchers = () => {
    for (const w of watchers.values()) {
      try { w.close(); } catch { continue; }
    }
    watchers.clear();
  };

  const syncWatchers = () => {
    if (closed) return;
    let resolved: { protoDir: string; realRoot: string } | undefined;
    try {
      resolved = resolveProtoDir(root);
    } catch {
      resolved = undefined;
    }
    if (!resolved) {
      closeDirWatchers();
      if (!pollTimer) {
        pollTimer = setInterval(() => {
          if (closed) return;
          if (fs.existsSync(path.join(root, PROTO_DIR))) checkChanged();
        }, 1500);
        pollTimer.unref?.();
      }
      return;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    const present = new Set(collectProtoDirs(resolved.realRoot));
    for (const dir of present) {
      if (watchers.has(dir)) continue;
      try {
        const w = fs.watch(dir, { recursive: false, persistent: false }, () => checkChanged());
        w.on("error", () => {
          if (watchers.get(dir) === w) watchers.delete(dir);
          w.close();
          checkChanged();
        });
        watchers.set(dir, w);
      } catch {
        continue;
      }
    }
    for (const [dir, w] of watchers) {
      if (!present.has(dir)) {
        watchers.delete(dir);
        w.close();
      }
    }
  };

  try {
    parentWatch = fs.watch(root, { recursive: false, persistent: false }, (_ev, name) => {
      if (!name || name === PROTO_DIR) checkChanged();
    });
    parentWatch.on("error", () => {
      parentWatch?.close();
      parentWatch = undefined;
    });
  } catch {
    parentWatch = undefined;
  }

  syncWatchers();
  return {
    close() {
      closed = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      parentWatch?.close();
      parentWatch = undefined;
      closeDirWatchers();
    },
  };
}

function parsePctPoint(raw: unknown, field: string, status: number): PctPoint {
  if (!Array.isArray(raw) || raw.length !== 2) {
    throw new PrototypeError(status, `${field} must be a [x, y] pair`);
  }
  const [x, y] = raw;
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new PrototypeError(status, `${field} coordinates must be finite numbers`);
  }
  if (x < 0 || x > 100 || y < 0 || y > 100) {
    throw new PrototypeError(status, `${field} coordinates must be between 0 and 100`);
  }
  return [round1(x), round1(y)];
}

function parseNoteText(raw: unknown, status: number): string {
  if (typeof raw !== "string") {
    throw new PrototypeError(status, "note must be a string");
  }
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_NOTE_LEN) {
    throw new PrototypeError(status, `note must be between 1 and ${MAX_NOTE_LEN} characters`);
  }
  return trimmed;
}

function parseOptionalBounded(raw: unknown, maxLen: number, field: string, status: number): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new PrototypeError(status, `${field} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > maxLen) {
    throw new PrototypeError(status, `${field} must be at most ${maxLen} characters`);
  }
  return trimmed;
}

function parseOptionalVp(raw: unknown, status: number): PrototypeViewport | undefined {
  if (raw === undefined) return undefined;
  if (raw !== "m") {
    throw new PrototypeError(status, "vp must be 'm'");
  }
  return "m";
}

function canonicalNote(note: PrototypeNote): PrototypeNote {
  return {
    id: note.id,
    file: note.file,
    ...(note.sel !== undefined ? { sel: note.sel } : {}),
    ...(note.txt !== undefined ? { txt: note.txt } : {}),
    xy: note.xy,
    ...(note.at !== undefined ? { at: note.at } : {}),
    ...(note.vp !== undefined ? { vp: note.vp } : {}),
    note: note.note,
  };
}

function serializeNotes(notes: readonly PrototypeNote[]): string {
  if (notes.length === 0) return '{\n  "v": 1,\n  "notes": []\n}\n';
  const lines = notes.map((entry) => `    ${JSON.stringify(canonicalNote(entry))}`);
  return `{\n  "v": 1,\n  "notes": [\n${lines.join(",\n")}\n  ]\n}\n`;
}

function writeAtomic(file: string, text: string): void {
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temporary, text, "utf8");
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function noteIdWritten(value: string): boolean {
  return value.replace(/(?:\p{Cc}|\p{Cf}|\p{Cs}|\p{Co}|\p{Cn}|\p{M}|\p{Default_Ignorable_Code_Point}|[\u11a7\u11ff\u{16fe4}]|[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u180f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\ufffc\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}])/gu, "").trim().length > 0;
}

function parseStoredNote(raw: unknown): PrototypeNote {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PrototypeError(409, "invalid prototype/.notes.json: note entry must be an object");
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== "string" || !noteIdWritten(rec.id)) {
    throw new PrototypeError(409, "invalid prototype/.notes.json: note id is required");
  }
  let file: string;
  try {
    file = parseProtoFile(rec.file);
  } catch {
    throw new PrototypeError(409, "invalid prototype/.notes.json: invalid note file path");
  }
  const xy = parsePctPoint(rec.xy, "xy", 409);
  const sel = parseOptionalBounded(rec.sel, MAX_SEL_LEN, "sel", 409);
  const txt = parseOptionalBounded(rec.txt, MAX_TXT_LEN, "txt", 409);
  const at = rec.at === undefined ? undefined : parsePctPoint(rec.at, "at", 409);
  const vp = parseOptionalVp(rec.vp, 409);
  const note = parseNoteText(rec.note, 409);
  return canonicalNote({ id: rec.id.trim(), file, xy, sel, txt, at, vp, note });
}

function readNotesStrict(realRoot: string): PrototypeNote[] {
  const notesPath = path.join(realRoot, NOTES_FILE);
  const stat = fs.lstatSync(notesPath, { throwIfNoEntry: false });
  if (!stat) return [];
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PrototypeError(409, "prototype/.notes.json must be a regular file");
  }
  const realNotes = fs.realpathSync(notesPath);
  if (!realNotes.startsWith(realRoot + path.sep)) {
    throw new PrototypeError(409, "prototype/.notes.json escapes prototype/");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(realNotes, "utf8"));
  } catch {
    throw new PrototypeError(409, "prototype/.notes.json is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PrototypeError(409, "prototype/.notes.json must be a JSON object");
  }
  const doc = parsed as Record<string, unknown>;
  if (doc.v !== 1 || !Array.isArray(doc.notes)) {
    throw new PrototypeError(409, "prototype/.notes.json must have v: 1 and a notes array");
  }
  if (doc.notes.length > MAX_NOTES) {
    throw new PrototypeError(409, `prototype/.notes.json exceeds maximum of ${MAX_NOTES} notes`);
  }
  const seen = new Set<string>();
  return doc.notes.map((entry) => {
    const parsedNote = parseStoredNote(entry);
    if (seen.has(parsedNote.id)) {
      throw new PrototypeError(409, `prototype/.notes.json has duplicate note id ${parsedNote.id}`);
    }
    seen.add(parsedNote.id);
    return parsedNote;
  });
}

function nextNoteId(notes: readonly PrototypeNote[]): string {
  const used = new Set(notes.map((n) => n.id));
  let max = 0;
  for (const n of notes) {
    const match = /^n(\d+)$/.exec(n.id);
    if (match) {
      const value = Number.parseInt(match[1], 10);
      if (value > max) max = value;
    }
  }
  let candidate = max + 1;
  while (used.has(`n${candidate}`)) candidate++;
  return `n${candidate}`;
}

export function listPrototypes(root: string, slot: number, token = ""): PrototypesSnapshot {
  let resolved: { protoDir: string; realRoot: string } | undefined;
  try {
    resolved = resolveProtoDir(root);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      slot,
      token,
      exists: false,
      filesStamp: "invalid",
      notesStamp: "invalid",
      files: [],
      notes: [],
      notesError: message,
    };
  }
  if (!resolved) {
    return {
      slot,
      token,
      exists: false,
      filesStamp: "missing",
      notesStamp: "missing",
      files: [],
      notes: [],
    };
  }
  const scanned = walkProtoFiles(resolved.realRoot);
  const stamps = stampsFromScan(resolved.realRoot, scanned);
  const htmlFiles = scanned
    .filter((f) => /\.html?$/i.test(f.rel))
    .sort((a, b) => {
      if (a.rel === "index.html") return -1;
      if (b.rel === "index.html") return 1;
      return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
    });
  let notes: PrototypeNote[] = [];
  let notesError: string | undefined;
  try {
    notes = readNotesStrict(resolved.realRoot);
  } catch (e) {
    notesError = e instanceof Error ? e.message : String(e);
  }
  const counts = new Map<string, number>();
  for (const note of notes) {
    counts.set(note.file, (counts.get(note.file) ?? 0) + 1);
  }
  const files: PrototypeFile[] = htmlFiles.map((f) => ({
    file: f.rel,
    ...prototypeInfo(f.real, f.rel, f.stat),
    openNotes: counts.get(f.rel) ?? 0,
  }));
  return {
    slot,
    token,
    exists: true,
    filesStamp: stamps.filesStamp,
    notesStamp: stamps.notesStamp,
    files,
    notes,
    ...(notesError !== undefined ? { notesError } : {}),
  };
}

export function mutateProtoNotes(root: string, rawBody: unknown, slot: number, token = ""): ProtoNoteMutationResult {
  if (rawBody === null || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new PrototypeError(400, "request body must be an object");
  }
  const resolved = resolveProtoDir(root);
  if (!resolved) {
    throw new PrototypeError(404, "prototype directory does not exist");
  }
  const { realRoot } = resolved;
  const notesPath = path.join(realRoot, NOTES_FILE);
  const existing = readNotesStrict(realRoot);
  const body = rawBody as Record<string, unknown>;

  if (body.op === "add") {
    if (existing.length >= MAX_NOTES) {
      throw new PrototypeError(400, `maximum of ${MAX_NOTES} notes reached`);
    }
    const file = parseProtoFile(body.file);
    if (!/\.html?$/i.test(file)) {
      throw new PrototypeError(400, "prototype note file must be an HTML file");
    }
    containFile(realRoot, file);
    const xy = parsePctPoint(body.xy, "xy", 400);
    const sel = parseOptionalBounded(body.sel, MAX_SEL_LEN, "sel", 400);
    const txt = parseOptionalBounded(body.txt, MAX_TXT_LEN, "txt", 400);
    const at = body.at === undefined ? undefined : parsePctPoint(body.at, "at", 400);
    const vp = parseOptionalVp(body.vp, 400);
    const note = parseNoteText(body.note, 400);
    const id = nextNoteId(existing);
    const nextNotes = [...existing, canonicalNote({ id, file, xy, sel, txt, at, vp, note })];
    writeAtomic(notesPath, serializeNotes(nextNotes));
    return { id, snapshot: listPrototypes(root, slot, token) };
  }

  if (body.op === "edit") {
    if (typeof body.id !== "string" || !noteIdWritten(body.id)) {
      throw new PrototypeError(400, "note id is required");
    }
    const id = body.id.trim();
    const note = parseNoteText(body.note, 400);
    const index = existing.findIndex((n) => n.id === id);
    if (index < 0) throw new PrototypeError(404, "note not found");
    const nextNotes = existing.map((entry, idx) => (idx === index ? canonicalNote({ ...entry, note }) : entry));
    writeAtomic(notesPath, serializeNotes(nextNotes));
    return { id, snapshot: listPrototypes(root, slot, token) };
  }

  if (body.op === "delete") {
    if (typeof body.id !== "string" || !noteIdWritten(body.id)) {
      throw new PrototypeError(400, "note id is required");
    }
    const id = body.id.trim();
    const index = existing.findIndex((n) => n.id === id);
    if (index < 0) throw new PrototypeError(404, "note not found");
    const nextNotes = existing.filter((_, idx) => idx !== index);
    if (nextNotes.length === 0) {
      fs.rmSync(notesPath, { force: true });
    } else {
      writeAtomic(notesPath, serializeNotes(nextNotes));
    }
    return { id, snapshot: listPrototypes(root, slot, token) };
  }

  throw new PrototypeError(400, "invalid prototype note operation");
}

const BRIDGE_SOURCE = `(function(cfg){
if(window.__vsProtoBridge)return;
window.__vsProtoBridge=true;
var FILE=cfg.file,ORIGIN=cfg.studioOrigin;
var token="",mode="interact",pins=[],theme="light",raf=0,pulseId="",pulseTimer=0;
var host=document.createElement("div");
host.setAttribute("data-vs-proto-overlay","");
host.style.cssText="position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;";
var shadow=host.attachShadow({mode:"open"});
var style=document.createElement("style");
style.textContent=
".wrap{position:fixed;inset:0;pointer-events:none;font-family:system-ui,-apple-system,sans-serif;}"+
".hover{position:fixed;display:none;pointer-events:none;border:2px solid #2563eb;background:rgba(37,99,235,0.08);border-radius:4px;box-sizing:border-box;transition:all 40ms ease-out;}"+
".dark .hover{border-color:#60a5fa;background:rgba(96,165,250,0.12);}"+
".pin{position:fixed;pointer-events:auto;cursor:pointer;transform:translate(-50%,-50%);min-width:24px;height:24px;padding:0 5px;border-radius:999px;border:2px solid #ffffff;background:#18181b;color:#ffffff;font-size:11px;font-weight:600;line-height:20px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,0.28);display:inline-flex;align-items:center;justify-content:center;}"+
".pin::after{content:'';position:absolute;inset:-10px;}"+
".pin:focus-visible{outline:2px solid #2563eb;outline-offset:2px;}"+
".dark .pin{border-color:#18181b;background:#fafafa;color:#18181b;}"+
".dark .pin:focus-visible{outline-color:#60a5fa;}"+
".pin.active{background:#2563eb;color:#ffffff;border-color:#ffffff;transform:translate(-50%,-50%) scale(1.14);}"+
".dark .pin.active{background:#60a5fa;color:#09090b;border-color:#18181b;}"+
"@keyframes vsPulse{0%{box-shadow:0 0 0 0 rgba(37,99,235,0.65);}70%{box-shadow:0 0 0 14px rgba(37,99,235,0);}100%{box-shadow:0 0 0 0 rgba(37,99,235,0);}}"+
".pin.pulse{animation:vsPulse 850ms ease-out;}"+
"@media(prefers-reduced-motion:reduce){.hover{transition:none;}.pin.pulse{animation:none;}}";
var wrap=document.createElement("div");
wrap.className="wrap";
var hoverBox=document.createElement("div");
hoverBox.className="hover";
var pinLayer=document.createElement("div");
wrap.appendChild(hoverBox);
wrap.appendChild(pinLayer);
shadow.appendChild(style);
shadow.appendChild(wrap);
var cursorStyle=document.createElement("style");
cursorStyle.setAttribute("data-vs-proto-cursor","");
cursorStyle.textContent="html,html *{cursor:crosshair!important;}";
function mount(){
  if(!host.isConnected&&document.documentElement)document.documentElement.appendChild(host);
}
function clamp(v,lo,hi){return Math.max(lo,Math.min(hi,v));}
function round1(v){return Math.round(v*10)/10;}
function docSize(){
  var de=document.documentElement;
  return{w:Math.max(de?de.scrollWidth:0,de?de.clientWidth:0,1),h:Math.max(de?de.scrollHeight:0,de?de.clientHeight:0,1)};
}
function cssEsc(v){
  if(typeof CSS!=="undefined"&&typeof CSS.escape==="function")return CSS.escape(v);
  return String(v).replace(/[^a-zA-Z0-9_-]/g,function(c){return "\\\\"+c;});
}
function isUnique(sel){
  try{return document.querySelectorAll(sel).length===1;}catch(_){return false;}
}
function protoAttr(el){
  var v=el.getAttribute&&el.getAttribute("data-proto-id");
  return v&&v.trim()?v.trim():"";
}
function buildSelector(target){
  if(!target||target===document.documentElement||target===document.body)return undefined;
  var ownPid=protoAttr(target);
  if(ownPid){
    var s='[data-proto-id="'+ownPid.replace(/\\\\/g,"\\\\\\\\").replace(/"/g,'\\\\"')+'"]';
    if(s.length<=160&&isUnique(s))return s;
  }
  if(target.id){
    var byId="#"+cssEsc(target.id);
    if(byId.length<=160&&isUnique(byId))return byId;
  }
  var parts=[];
  var cur=target;
  var anchor="";
  while(cur&&cur.nodeType===1&&cur!==document.documentElement){
    var pid=protoAttr(cur);
    if(pid){
      var ps='[data-proto-id="'+pid.replace(/\\\\/g,"\\\\\\\\").replace(/"/g,'\\\\"')+'"]';
      if(isUnique(ps)){anchor=ps;break;}
    }
    if(cur.id){
      var ids="#"+cssEsc(cur.id);
      if(isUnique(ids)){anchor=ids;break;}
    }
    var tag=cur.tagName.toLowerCase();
    var seg=tag;
    var parent=cur.parentElement;
    if(parent){
      var same=0,idx=0;
      for(var i=0;i<parent.children.length;i++){
        if(parent.children[i].tagName===cur.tagName){
          same++;
          if(parent.children[i]===cur)idx=same;
        }
      }
      if(same>1)seg=tag+":nth-of-type("+idx+")";
    }
    parts.unshift(seg);
    cur=parent;
  }
  if(anchor){
    var full=parts.length?anchor+" > "+parts.join(" > "):anchor;
    if(full.length<=160&&isUnique(full))return full;
    if(anchor.length<=160)return anchor;
  }
  for(var k=parts.length-1;k>=0;k--){
    var suffix=parts.slice(k).join(" > ");
    if(suffix.length<=160&&isUnique(suffix))return suffix;
  }
  return undefined;
}
function extractTxt(el){
  if(!el)return undefined;
  var raw=(typeof el.innerText==="string"&&el.innerText)||el.getAttribute("aria-label")||el.getAttribute("alt")||el.getAttribute("placeholder")||el.getAttribute("title")||"";
  var clean=Array.from(raw.replace(/\\s+/g," ").trim()).slice(0,80).join("");
  return clean||undefined;
}
function pinCoords(pin){
  if(pin.sel){
    try{
      var el=document.querySelector(pin.sel);
      if(el){
        var r=el.getBoundingClientRect();
        if(r.width>0||r.height>0){
          var ax=pin.at?pin.at[0]:50,ay=pin.at?pin.at[1]:50;
          return{x:r.left+r.width*(ax/100),y:r.top+r.height*(ay/100)};
        }
      }
    }catch(_){}
  }
  var sz=docSize();
  return{x:(pin.xy[0]/100)*sz.w-window.scrollX,y:(pin.xy[1]/100)*sz.h-window.scrollY};
}
var pinButtons=new Map();
function renderPins(){
  raf=0;
  mount();
  wrap.className=theme==="dark"?"wrap dark":"wrap";
  if(mode!=="comment")hoverBox.style.display="none";
  var keep=new Set();
  for(var i=0;i<pins.length;i++){
    var p=pins[i];
    keep.add(p.id);
    var pt=pinCoords(p);
    var btn=pinButtons.get(p.id);
    if(!btn){
      btn=document.createElement("button");
      btn.type="button";
      btn.dataset.pinId=p.id;
      (function(id){
        btn.addEventListener("click",function(ev){
          ev.preventDefault();
          ev.stopPropagation();
          if(!token||window.parent===window)return;
          window.parent.postMessage({type:"vs-proto:selectPin",token:token,id:id},ORIGIN);
        });
      })(p.id);
      pinButtons.set(p.id,btn);
      pinLayer.appendChild(btn);
    }
    var cls="pin"+(p.active?" active":"")+(pulseId===p.id?" pulse":"");
    if(btn.className!==cls)btn.className=cls;
    btn.style.left=pt.x+"px";
    btn.style.top=pt.y+"px";
    var txt=String(p.num);
    if(btn.textContent!==txt)btn.textContent=txt;
    var aria="Note "+p.num;
    if(btn.getAttribute("aria-label")!==aria)btn.setAttribute("aria-label",aria);
  }
  pinButtons.forEach(function(el,id){
    if(!keep.has(id)){
      el.remove();
      pinButtons.delete(id);
    }
  });
}
function scheduleRender(){
  if(!raf)raf=window.requestAnimationFrame(renderPins);
}
function setMode(next){
  mode=next==="comment"?"comment":"interact";
  if(mode==="comment"){
    var targetHead=document.head||document.documentElement;
    if(!cursorStyle.isConnected&&targetHead)targetHead.appendChild(cursorStyle);
  }else{
    if(cursorStyle.isConnected)cursorStyle.remove();
    hoverBox.style.display="none";
  }
}
function isOverlayEvent(ev){
  if(ev.target===host||host.contains(ev.target))return true;
  if(typeof ev.composedPath==="function"){
    var path=ev.composedPath();
    for(var i=0;i<path.length;i++)if(path[i]===host)return true;
  }
  return false;
}
window.addEventListener("mousemove",function(ev){
  if(mode!=="comment"){hoverBox.style.display="none";return;}
  if(isOverlayEvent(ev)){hoverBox.style.display="none";return;}
  var el=ev.target instanceof Element?ev.target:null;
  if(!el||el===document.documentElement||el===document.body){hoverBox.style.display="none";return;}
  var r=el.getBoundingClientRect();
  if(r.width<=0&&r.height<=0){hoverBox.style.display="none";return;}
  hoverBox.style.display="block";
  hoverBox.style.left=r.left+"px";
  hoverBox.style.top=r.top+"px";
  hoverBox.style.width=r.width+"px";
  hoverBox.style.height=r.height+"px";
},true);
window.addEventListener("mouseleave",function(){hoverBox.style.display="none";});
window.addEventListener("click",function(ev){
  if(mode!=="comment"||isOverlayEvent(ev))return;
  ev.preventDefault();
  ev.stopPropagation();
  if(typeof ev.stopImmediatePropagation==="function")ev.stopImmediatePropagation();
  if(!token||window.parent===window)return;
  var target=ev.target instanceof Element?ev.target:document.body;
  var sz=docSize();
  var xy=[clamp(round1((ev.pageX/sz.w)*100),0,100),clamp(round1((ev.pageY/sz.h)*100),0,100)];
  var sel=buildSelector(target);
  var anchorEl=target;
  if(sel){try{anchorEl=document.querySelector(sel)||target;}catch(_){anchorEl=target;}}
  var at;
  if(anchorEl){
    var r=anchorEl.getBoundingClientRect();
    if(r.width>0&&r.height>0){
      at=[clamp(round1(((ev.clientX-r.left)/r.width)*100),0,100),clamp(round1(((ev.clientY-r.top)/r.height)*100),0,100)];
    }
  }
  var txt=extractTxt(anchorEl);
  var msg={type:"vs-proto:pick",token:token,file:FILE,xy:xy};
  if(sel)msg.sel=sel;
  if(txt)msg.txt=txt;
  if(at)msg.at=at;
  window.parent.postMessage(msg,ORIGIN);
},true);
window.addEventListener("message",function(ev){
  if(ev.source!==window.parent||ev.origin!==ORIGIN)return;
  var msg=ev.data;
  if(!msg||typeof msg!=="object")return;
  if(msg.type==="vs-proto:sync"&&typeof msg.token==="string"){
    token=msg.token;
    theme=msg.theme==="dark"?"dark":"light";
    pins=Array.isArray(msg.pins)?msg.pins:[];
    setMode(msg.mode);
    if(raf){window.cancelAnimationFrame(raf);raf=0;}
    renderPins();
    return;
  }
  if(msg.type==="vs-proto:focus"&&msg.token===token){
    var scrolled=false;
    if(typeof msg.sel==="string"){
      try{
        var el=document.querySelector(msg.sel);
        if(el&&typeof el.scrollIntoView==="function"){
          el.scrollIntoView({behavior:"smooth",block:"center",inline:"center"});
          scrolled=true;
        }
      }catch(_){}
    }
    if(!scrolled&&Array.isArray(msg.xy)&&msg.xy.length===2){
      var sz=docSize();
      var tx=Math.max(0,(msg.xy[0]/100)*sz.w-window.innerWidth/2);
      var ty=Math.max(0,(msg.xy[1]/100)*sz.h-window.innerHeight/2);
      window.scrollTo({left:tx,top:ty,behavior:"smooth"});
    }
    pulseId=typeof msg.id==="string"?msg.id:"";
    if(pulseTimer)window.clearTimeout(pulseTimer);
    pulseTimer=window.setTimeout(function(){pulseId="";scheduleRender();},900);
    scheduleRender();
  }
});
window.addEventListener("scroll",scheduleRender,{capture:true,passive:true});
window.addEventListener("resize",scheduleRender,{passive:true});
if(typeof MutationObserver==="function"&&document.documentElement){
  new MutationObserver(function(muts){
    for(var i=0;i<muts.length;i++){
      if(muts[i].target!==host&&muts[i].target!==cursorStyle){scheduleRender();return;}
    }
  }).observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:["style","class","hidden","open"]});
}
if(typeof ResizeObserver==="function"&&document.documentElement){
  new ResizeObserver(scheduleRender).observe(document.documentElement);
}
function notifyReady(){
  mount();
  if(window.parent===window)return;
  window.parent.postMessage({type:"vs-proto:ready",file:FILE,title:document.title||""},ORIGIN);
}
if(document.readyState==="loading"){
  document.addEventListener("DOMContentLoaded",notifyReady,{once:true});
}else{
  notifyReady();
}
window.addEventListener("load",function(){if(!token)notifyReady();},{once:true});
})`;

function findLastClosingTagOutsideRaw(html: string, tagName: "body" | "html"): number {
  const tokenRe = /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<\/(body|html)\s*>/gi;
  let last = -1;
  for (const match of html.matchAll(tokenRe)) {
    if (match[1]?.toLowerCase() === tagName) last = match.index!;
  }
  return last;
}

function injectBridge(html: string, file: string, studioOrigin: string): string {
  const payload = JSON.stringify({ file, studioOrigin })
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const script = `<script data-vs-proto-bridge>${BRIDGE_SOURCE}(${payload});</script>`;
  const bodyIdx = findLastClosingTagOutsideRaw(html, "body");
  if (bodyIdx >= 0) {
    return `${html.slice(0, bodyIdx)}${script}${html.slice(bodyIdx)}`;
  }
  const htmlIdx = findLastClosingTagOutsideRaw(html, "html");
  if (htmlIdx >= 0) {
    return `${html.slice(0, htmlIdx)}${script}${html.slice(htmlIdx)}`;
  }
  return `${html}${script}`;
}

export function resolvePrototypeAsset(root: string, rawRelPath: string, studioOrigin: string): PrototypeAsset {
  const relPath = parseProtoFile(rawRelPath);
  const resolved = resolveProtoDir(root);
  if (!resolved) {
    throw new PrototypeError(404, "prototype directory does not exist");
  }
  const realFile = containFile(resolved.realRoot, relPath);
  const ext = path.posix.extname(relPath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  const isHtml = ext === ".html" || ext === ".htm";
  if (!isHtml) {
    return { body: fs.readFileSync(realFile), contentType, isHtml: false };
  }
  const html = fs.readFileSync(realFile, "utf8");
  return { body: Buffer.from(injectBridge(html, relPath, studioOrigin), "utf8"), contentType, isHtml: true };
}
