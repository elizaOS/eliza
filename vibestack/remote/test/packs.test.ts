import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { fetch as worker, type CacheBucket, type CacheEnvironment } from "../../remote-cache.ts";
import { admit, emptyLedger, entryFormat, exchange, pack, platformClass, poolPath, refused, shareParts, slotKey, slotOf, unpack, type EntryFormat, type Ledger, type PackRef, type PackRemote } from "../packs.ts";

const TOKENS = { read: "reader-".padEnd(48, "r"), write: "writer-".padEnd(48, "w"), box: "boxer-".padEnd(48, "b") };
const dirs: string[] = [];
const boatId = process.env.BOAT_ID;
afterEach(() => {
  Object.assign(cache, { intercept: null, stored: null, delayMs: 0 });
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  if (boatId === undefined) delete process.env.BOAT_ID;
  else process.env.BOAT_ID = boatId;
});

const temp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-packs-")); dirs.push(dir); return dir; };
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const why = (stage: string, parts: unknown = { code: "c" }) => `${JSON.stringify({ stage, subject: "s", at: new Date().toISOString(), parts })}\n{"ok":true}`;

/** A spec entry file as cache.ts writes it: "<stage>-...-<24 hex>.json.zst" holding the why line and the value. */
function entry(stage = "prove"): { name: string; bytes: Buffer } {
  return { name: `${stage}-subject-${randomBytes(12).toString("hex")}.json.zst`, bytes: zstdCompressSync(why(stage)) };
}

/** A spec entry file as an older cache.ts writes it, and grace, feed and thenetwork still do: the value alone. */
function plainEntry(stage = "action", value: unknown = { ok: true }): { name: string; bytes: Buffer } {
  return { name: `${stage}-${randomBytes(12).toString("hex")}.json.zst`, bytes: zstdCompressSync(JSON.stringify(value)) };
}

/** Writes entries into <pool>/<slug>/ and returns them as "<slug>/<name>" items. */
function computed(pool: string, slug: string, count: number, make: () => { name: string; bytes: Buffer } = entry): string[] {
  fs.mkdirSync(path.join(pool, slug), { recursive: true });
  return Array.from({ length: count }, () => {
    const { name, bytes } = make();
    fs.writeFileSync(path.join(pool, slug, name), bytes);
    return `${slug}/${name}`;
  });
}

const held = (pool: string, items: readonly string[]) => items.filter((item) => fs.existsSync(path.join(pool, item)));
const idFor = (slot: number, not?: string) => Array.from({ length: 400 }, (_, i) => `bx_${i}`).find((id) => slotOf(id) === slot && id !== not)!;

const CLASS = "linux-x64-test";
const DAY_MS = 24 * 60 * 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The cache worker over an in-memory bucket, behind a real HTTP server whose faults a test sets. */
const cache = {
  url: "", log: [] as string[], objects: new Map<string, Uint8Array>(), server: null as http.Server | null, env: null as CacheEnvironment | null,
  /** Answers a request with this status in the worker's place. */
  intercept: null as ((line: string) => number | undefined) | null,
  /** Runs once the worker has handled a request, before the client hears of it. */
  stored: null as ((line: string) => void) | null,
  delayMs: 0,
};
const objectKey = (hash: string) => `lalalune/vibestack/box/${hash}`;
const slotObject = (repo: string, slot: number, format: EntryFormat = "keyed") => objectKey(slotKey(repo, CLASS, format, slot));
const listed = (repo: string, slot: number, format: EntryFormat = "keyed") =>
  (JSON.parse(Buffer.from(cache.objects.get(slotObject(repo, slot, format))!).toString()) as { packs: PackRef[] }).packs.map((ref) => ref.sha256);
const packRequests = (since: number, method: string, refs: readonly Pick<PackRef, "sha256">[]) =>
  cache.log.slice(since).filter((line) => refs.some((ref) => line === `${method} /v8/artifacts/${ref.sha256}?slug=vibestack`));

beforeAll(async () => {
  Object.assign(globalThis, {
    FixedLengthStream: class {
      readonly readable: ReadableStream<Uint8Array>;
      readonly writable: WritableStream<Uint8Array>;
      constructor() { const pipe = new TransformStream<Uint8Array, Uint8Array>(); this.readable = pipe.readable; this.writable = pipe.writable; }
    },
  });
  const meta = new Map<string, Record<string, string>>();
  const artifact = (key: string) => {
    const bytes = cache.objects.get(key);
    return bytes ? { size: bytes.length, httpEtag: `"${key}"`, customMetadata: meta.get(key) ?? {} } : null;
  };
  const bucket: CacheBucket = {
    head: (key) => Promise.resolve(artifact(key)),
    get: (key) => { const found = artifact(key); return Promise.resolve(found && { ...found, body: new Blob([new Uint8Array(cache.objects.get(key)!)]).stream() }); },
    put: async (key, body, options) => {
      cache.objects.set(key, body instanceof Uint8Array ? body : await new Response(body).bytes());
      meta.set(key, options.customMetadata);
      return artifact(key);
    },
  };
  const env = cache.env = { CACHE_BUCKET: bucket, CACHE_READ_TOKEN: TOKENS.read, CACHE_WRITE_TOKEN: TOKENS.write, CACHE_BOX_TOKEN: TOKENS.box };
  cache.server = http.createServer((req, res) => {
    const line = `${req.method} ${req.url}`;
    cache.log.push(line);
    res.on("error", () => undefined);
    const status = cache.intercept?.(line);
    if (status !== undefined) {
      req.resume();
      res.writeHead(status).end();
      return;
    }
    void sleep(cache.delayMs).then(async () => {
      if (req.destroyed) return;
      const headers = new Headers(Object.entries(req.headers).flatMap(([name, value]) => value === undefined ? [] : [[name, String(value)] as [string, string]]));
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
      const response = await worker(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, ...body ? { body, duplex: "half" } : {} }), env);
      cache.stored?.(line);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) for await (const chunk of response.body) res.write(chunk);
      res.end();
    }).catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => cache.server!.listen(0, "127.0.0.1", resolve));
  cache.url = `http://127.0.0.1:${(cache.server.address() as { port: number }).port}`;
});
afterAll(async () => {
  cache.server?.closeAllConnections();
  await new Promise((resolve) => cache.server?.close(resolve));
});

const remote = (mode: PackRemote["mode"] = "rw"): PackRemote => ({ apiUrl: cache.url, token: TOKENS.box, mode });
const put = async (hash: string, bytes: Uint8Array) => {
  const response = await fetch(`${cache.url}/v8/artifacts/${hash}`, { method: "PUT", headers: { Authorization: `Bearer ${TOKENS.box}` }, body: new Uint8Array(bytes) });
  expect(response.status).toBe(200);
};

/** One box: a pool, a ledger, the id that picks its slot, and what each round that did anything would add to the run's line. */
function box(id: string, repo = `repo-${randomBytes(4).toString("hex")}`) {
  const pool = temp();
  const lines: string[] = [];
  let ledger: Ledger = emptyLedger;
  return {
    pool, lines, repo,
    get ledger() { return ledger; },
    set ledger(next: Ledger) { ledger = next; },
    async exchange(fresh: readonly string[] = [], mode: PackRemote["mode"] = "rw", deadline?: number) {
      process.env.BOAT_ID = id;
      const result = await exchange(remote(mode), { key: repo, platformClass: CLASS, pool }, { ...ledger, fresh: [...ledger.fresh, ...fresh] }, deadline);
      ledger = result.ledger;
      const parts = shareParts(result);
      if (parts.length > 0) lines.push(parts.join("; "));
      return result;
    },
  };
}

describe("packs", () => {
  it("round-trips entries through the archive format and refuses anything else", () => {
    const entries = [{ name: ".spec-cache/a", bytes: Buffer.from("one") }, { name: ".spec-cache~formal/b", bytes: Buffer.alloc(0) }, { name: "ünï/c", bytes: randomBytes(70_000) }];
    const bytes = pack(entries);
    expect(unpack(bytes).map(({ name, bytes }) => [name, Buffer.from(bytes).toString("hex")])).toEqual(entries.map(({ name, bytes }) => [name, bytes.toString("hex")]));
    expect(unpack(pack([]))).toEqual([]);
    for (const broken of [bytes.subarray(0, bytes.length - 1), Buffer.concat([Buffer.from("vspack2"), bytes.subarray(7)]), Buffer.concat([bytes, Buffer.from([0, 0])])])
      expect(() => unpack(broken)).toThrow();
  });

  it("admits only well-formed spec results, in the format the reader's cache.ts keeps", () => {
    const good = entry("traces");
    const hex = randomBytes(12).toString("hex");
    expect(admit(good.name, good.bytes, "keyed")).toBe(true);
    expect(admit(good.name.replace(".zst", ".gz"), gzipSync(why("traces")), "keyed")).toBe(true);
    expect(admit(`traces-${"a".repeat(255 - 41)}-${hex}.json.zst`, good.bytes, "keyed")).toBe(true);
    const rejected: [string, string, Uint8Array][] = [
      ["a name outside the entry pattern", "traces-subject-abc.json.zst", good.bytes],
      ["a temporary file", `${good.name}.tmp`, good.bytes],
      ["a path", `../${good.name}`, good.bytes],
      ["a name longer than 255 bytes", `traces-${"a".repeat(255 - 40)}-${hex}.json.zst`, good.bytes],
      ["a name with a NUL", `traces-a\0b-${hex}.json.zst`, good.bytes],
      ["a name with a line break", `traces-a\nb-${hex}.json.zst`, good.bytes],
      ["a name outside ASCII", `traces-ü-${hex}.json.zst`, good.bytes],
      ["bytes that do not decompress", good.name, Buffer.from("not zstd")],
      ["gzip bytes under a .zst name", good.name, gzipSync(why("traces"))],
      ["another stage", good.name, zstdCompressSync(why("prove"))],
      ["no parts", good.name, zstdCompressSync(`${JSON.stringify({ stage: "traces", subject: "s" })}\n{}`)],
      ["parts that are not an object", good.name, zstdCompressSync(why("traces", ["code"]))],
      ["a first line that is not JSON", good.name, zstdCompressSync("stage: traces\n{}")],
      ["no value line, which cache.ts deletes on read", good.name, zstdCompressSync(why("traces").split("\n")[0]!)],
      ["a value line that is not JSON, which cache.ts deletes on read", good.name, zstdCompressSync(`${why("traces").split("\n")[0]!}\n{"ok":`)],
    ];
    expect(rejected.filter(([, name, bytes]) => admit(name, bytes, "keyed")).map(([what]) => what)).toEqual([]);

    const plain = plainEntry("action", { states: [1, 2] });
    const big = (text: string) => zstdCompressSync(Buffer.from(text));
    const filler = `"${"x".repeat(17 * 1024 * 1024)}"`;
    const formats: [string, string, Uint8Array, EntryFormat | null][] = [
      ["a result with its key line", good.name, good.bytes, "keyed"],
      ["a result alone, as grace, feed and thenetwork write it", plain.name, plain.bytes, "plain"],
      ["a gzip result alone", plain.name.replace(".zst", ".gz"), gzipSync(JSON.stringify([1])), "plain"],
      ["a key line alone, which only an older reader keeps", good.name, zstdCompressSync(why("traces").split("\n")[0]!), "plain"],
      ["a result alone that is not JSON", plain.name, zstdCompressSync('{"ok":'), null],
      ["a key line for another stage", good.name, zstdCompressSync(why("prove")), null],
      ["a result past 16 MiB, taken by its ends", plain.name, big(`[${filler}]`), "plain"],
      ["a result past 16 MiB with its key line", good.name, big(`${why("traces").split("\n")[0]!}\n{"big":${filler}}`), "keyed"],
      ["a result past 16 MiB that does not close", plain.name, big(`[${filler}`), null],
    ];
    expect(formats.map(([what, name, bytes]) => [what, entryFormat(name, bytes)])).toEqual(formats.map(([what, , , format]) => [what, format]));
    expect([admit(plain.name, plain.bytes, "plain"), admit(plain.name, plain.bytes, "keyed"), admit(good.name, good.bytes, "plain")]).toEqual([true, false, false]);
  });

  it("places an entry only under a spec cache directory's slug, which seeding can turn back into a directory inside the worktree", () => {
    const { name } = entry();
    const slugs = (list: readonly string[]) => list.filter((slug) => poolPath(`${slug}/${name}`) !== null);
    const fine = [".spec-cache", ".spec-cache~formal", "packages~app~.spec-cache", "apps~web-2~@scope~my_pkg+x~.spec-cache~formal~a~b"];
    expect(slugs(fine)).toEqual(fine);
    expect(poolPath(`.spec-cache/${name}`)).toEqual({ slug: ".spec-cache", name });
    expect(slugs([
      "..~..~..~home~user~.config~vibestack", "..~.spec-cache", ".spec-cache~..", ".~.spec-cache", "~.spec-cache", ".spec-cache~", "a~~.spec-cache",
      "src", "ledger.json", ".incoming-x", "node_modules~x~.spec-cache", ".git~.spec-cache", ".spec-cache~node_modules", ".cache~selftest~.spec-cache", "apps~.turbo~.spec-cache",
      "a b~.spec-cache", "a\\b~.spec-cache", "a\0~.spec-cache", "ü~.spec-cache", "a~b~c~d~e~f~g~h~.spec-cache", `${"a".repeat(65)}~.spec-cache`, "",
    ])).toEqual([]);
    expect([`.spec-cache/sub/${name}`, `.spec-cache/${name}.tmp`, ".spec-cache", name].filter((item) => poolPath(item) !== null)).toEqual([]);
  });

  it("shares results only between boxes that run the same Node, whatever Node the box agent runs", () => {
    expect(platformClass("26.13.1")).toMatch(/^[0-9a-f]{16}$/);
    expect(platformClass("v26.13.1")).toBe(platformClass("26.13.1"));
    const versions = ["26.13.1", "26.13.0", "24.11.0", process.version];
    expect(new Set(versions.map(platformClass)).size).toBe(new Set(versions.map((v) => v.replace(/^v/, ""))).size);
  });

  it("one box publishes what it computed and another box imports every entry, once", async () => {
    const a = box(idFor(3));
    const b = box(idFor(9), a.repo);
    const items = [...computed(a.pool, ".spec-cache", 5), ...computed(a.pool, "packages~app~.spec-cache~formal", 3)];
    const published = await a.exchange(items);
    expect(published).toMatchObject({ pushed: 1, pulled: 0, rejected: 0 });
    expect(a.ledger.fresh).toEqual([]);
    expect(a.ledger.published.map((ref) => ref.entries)).toEqual([8]);
    expect([...cache.objects.keys()].filter((key) => key.endsWith(a.ledger.published[0]!.sha256) || key.endsWith(slotKey(a.repo, CLASS, "keyed", 3))).sort())
      .toEqual([`lalalune/vibestack/box/${a.ledger.published[0]!.sha256}`, `lalalune/vibestack/box/${slotKey(a.repo, CLASS, "keyed", 3)}`].sort());

    const imported = await b.exchange();
    expect(imported).toMatchObject({ pulled: 1, pushed: 0, rejected: 0, pulledBytes: a.ledger.published[0]!.bytes });
    expect(held(b.pool, items)).toEqual(items);
    for (const item of items) expect(fs.readFileSync(path.join(b.pool, item))).toEqual(fs.readFileSync(path.join(a.pool, item)));
    expect(Object.keys(b.ledger.imported)).toEqual([a.ledger.published[0]!.sha256]);
    expect(b.lines).toEqual([expect.stringMatching(/^pulled 1 pack\(s\) \(.* MB, 8 new results\)$/)]);
    expect(fs.readdirSync(b.pool).sort()).toEqual([".spec-cache", "packages~app~.spec-cache~formal"]);

    const before = cache.log.length;
    expect(await b.exchange()).toMatchObject({ pulled: 0, pushed: 0 });
    expect(cache.log.slice(before)).toEqual(["POST /v8/artifacts?slug=vibestack", `GET /v8/artifacts/${slotKey(a.repo, CLASS, "keyed", 3)}?slug=vibestack`]);
    expect(await a.exchange()).toMatchObject({ pulled: 0, pushed: 0 });
  });

  it("keeps the two entry formats apart: a box publishes each under its own slot, drops what no cache.ts would keep, and pulls only the formats its directories write", async () => {
    const a = box(idFor(3));
    const keyed = computed(a.pool, ".spec-cache", 2);
    const plain = computed(a.pool, "vendor~library~.spec-cache", 2, plainEntry);
    const cut = computed(a.pool, ".spec-cache", 1, () => ({ ...entry(), bytes: Buffer.from("cut short") }));
    expect(await a.exchange([...keyed, ...plain, ...cut])).toMatchObject({ pushed: 2, rejected: 1, ledger: { fresh: [] } });
    const of = (format: EntryFormat) => a.ledger.published.filter((ref) => ref.format === format);
    expect([of("keyed").map((ref) => ref.entries), of("plain").map((ref) => ref.entries)]).toEqual([[2], [2]]);
    expect([listed(a.repo, 3, "keyed"), listed(a.repo, 3, "plain")]).toEqual([of("keyed").map((ref) => ref.sha256), of("plain").map((ref) => ref.sha256)]);

    const cold = box(idFor(9), a.repo);
    expect(await cold.exchange()).toMatchObject({ pulled: 2, landed: 4, rejected: 0 });
    expect(held(cold.pool, [...keyed, ...plain, ...cut])).toEqual([...keyed, ...plain]);

    const older = box(idFor(10), a.repo);
    older.ledger = { ...emptyLedger, reads: { ".spec-cache": "plain" } };
    const before = cache.log.length;
    expect(await older.exchange()).toMatchObject({ pulled: 1, landed: 2, rejected: 0 });
    expect(packRequests(before, "GET", of("keyed"))).toEqual([]);
    expect(held(older.pool, [...keyed, ...plain])).toEqual(plain);

    const mixed = box(idFor(11), a.repo);
    mixed.ledger = { ...emptyLedger, reads: { ".spec-cache": "plain", "vendor~library~.spec-cache": "keyed" } };
    expect(await mixed.exchange()).toMatchObject({ pulled: 2, landed: 0, rejected: 0 });
    expect(held(mixed.pool, [...keyed, ...plain])).toEqual([]);

    const misfiledEntry = plainEntry();
    const misfiled = pack([{ name: `.spec-cache/${misfiledEntry.name}`, bytes: misfiledEntry.bytes }]);
    await put(sha256(misfiled), misfiled);
    await put(slotKey(a.repo, CLASS, "keyed", 12), Buffer.from(JSON.stringify({ v: 1, packs: [{ sha256: sha256(misfiled), bytes: misfiled.length, entries: 1, at: new Date().toISOString() }] })));
    const validKeyed = `.spec-cache/${misfiledEntry.name}`;
    fs.writeFileSync(path.join(cold.pool, validKeyed), zstdCompressSync(why("action")));
    expect(await cold.exchange([validKeyed])).toMatchObject({ pulled: 1, landed: 0, rejected: 1, pushed: 1, ledger: { fresh: [] } });
  });

  it("a box made from another's image owns none of its packs, and a box whose results another already published uploads only its own", async () => {
    const a = box(idFor(3));
    const items = computed(a.pool, ".spec-cache", 4);
    await a.exchange(items);
    const [theirs] = a.ledger.published;

    const copy = box(idFor(5), a.repo);
    fs.cpSync(a.pool, copy.pool, { recursive: true });
    copy.ledger = a.ledger;
    const before = cache.log.length;
    expect(await copy.exchange()).toMatchObject({ pushed: 0, pulled: 0 });
    expect(copy.ledger).toMatchObject({ box: idFor(5), published: [], imported: { [theirs!.sha256]: expect.any(String) } });
    expect(cache.log.slice(before).filter((line) => line.startsWith("PUT") || line.includes(theirs!.sha256))).toEqual([]);
    expect(cache.objects.has(slotObject(a.repo, 5))).toBe(false);

    const sibling = box(idFor(9), a.repo);
    fs.cpSync(a.pool, sibling.pool, { recursive: true });
    const own = computed(sibling.pool, ".spec-cache", 1);
    expect(await sibling.exchange([...items, ...own])).toMatchObject({ pulled: 1, landed: 0, pushed: 1, ledger: { fresh: [] } });
    expect(sibling.ledger.published.map((ref) => ref.entries)).toEqual([1]);
  });

  it("rejects a pack whose bytes do not match its key and drops a bad entry while the others land, asking for no pack twice", async () => {
    const reader = box(idFor(5));
    const good = [entry(), entry("tests"), entry("simulate")];
    const corrupt = { ...entry(), bytes: Buffer.from("corrupt") };
    const wrongStage = { ...entry("tests"), bytes: zstdCompressSync(why("prove")) };
    const mixed = pack([good[0]!, good[1]!, corrupt, wrongStage].map(({ name, bytes }) => ({ name: `.spec-cache/${name}`, bytes })));
    const forged = pack([entry()].map(({ name, bytes }) => ({ name: `.spec-cache/${name}`, bytes })));
    const forgedKey = sha256(pack([entry()].map(({ name, bytes }) => ({ name: `.spec-cache/${name}`, bytes }))));
    const escaping = pack([{ name: `../${entry().name}`, bytes: entry().bytes }]);
    const hex = () => randomBytes(12).toString("hex");
    const hostile = pack([
      ...["..~..~..~home~user~.config~vibestack", "src", "node_modules~x~.spec-cache", "ledger.json"].map((slug) => ({ name: `${slug}/${entry().name}`, bytes: entry().bytes })),
      { name: `.spec-cache/prove-${"x".repeat(300)}-${hex()}.json.zst`, bytes: entry().bytes },
      { name: `.spec-cache/prove-a\0b-${hex()}.json.zst`, bytes: entry().bytes },
      { name: `.spec-cache/${good[2]!.name}`, bytes: good[2]!.bytes },
    ]);
    await put(sha256(mixed), mixed);
    await put(forgedKey, forged);
    await put(sha256(escaping), escaping);
    await put(sha256(hostile), hostile);
    const at = new Date().toISOString();
    const missing = "f".repeat(64);
    const refs = [[sha256(mixed), mixed], [forgedKey, forged], [sha256(escaping), escaping], [sha256(hostile), hostile], [missing, Buffer.from("x")]]
      .map(([sha, bytes]) => ({ sha256: sha as string, bytes: (bytes as Buffer).length, entries: 1, at }));
    await put(slotKey(reader.repo, CLASS, "keyed", 12), Buffer.from(JSON.stringify({ v: 1, packs: refs })));

    const result = await reader.exchange();
    expect(result).toMatchObject({ pulled: 3, rejected: 1 + 2 + 1 + 6 });
    expect(fs.readdirSync(path.join(reader.pool, ".spec-cache")).sort()).toEqual(good.map(({ name }) => name).sort());
    expect(fs.readdirSync(reader.pool)).toEqual([".spec-cache"]);
    expect(Object.keys(reader.ledger.imported).sort()).toEqual(refs.map((ref) => ref.sha256).sort());
    expect(reader.lines).toEqual([expect.stringContaining("10 rejected")]);

    const before = cache.log.length;
    expect(await reader.exchange()).toMatchObject({ pulled: 0, rejected: 0 });
    expect(packRequests(before, "GET", refs)).toEqual([]);
    expect(reader.lines).toHaveLength(1);
  });

  it("two boxes that publish to one slot at once lose nothing once each publishes again", async () => {
    const id = idFor(7);
    const a = box(id);
    const b = box(id, a.repo);
    const c = box(idFor(1), a.repo);
    const first = [computed(a.pool, ".spec-cache", 3), computed(b.pool, ".spec-cache", 3)];
    await Promise.all([a.exchange(first[0]), b.exchange(first[1])]);
    const second = [computed(a.pool, ".spec-cache", 2), computed(b.pool, ".spec-cache", 2)];
    await a.exchange(second[0]);
    await b.exchange(second[1]);
    await c.exchange();
    const everything = [...first, ...second].flat();
    expect(held(c.pool, everything)).toEqual(everything);
  });

  it("a box whose slot another box replaced writes it again, in the round that lost it and in a later round with nothing new", async () => {
    const id = idFor(6);
    const a = box(id);
    const b = box(id, a.repo);
    const theirs = computed(b.pool, ".spec-cache", 2);
    await b.exchange(theirs);
    const stale = cache.objects.get(slotObject(a.repo, 6))!;
    const slotPut = `PUT /v8/artifacts/${slotKey(a.repo, CLASS, "keyed", 6)}?slug=vibestack`;
    let replaced = 0;
    cache.stored = (line) => { if (line === slotPut && replaced++ === 0) cache.objects.set(slotObject(a.repo, 6), stale); };
    const mine = computed(a.pool, ".spec-cache", 2);
    const before = cache.log.length;
    await a.exchange(mine);
    expect(replaced).toBe(2);
    expect(cache.log.slice(before).filter((line) => line === slotPut)).toHaveLength(2);
    expect(listed(a.repo, 6).sort()).toEqual([...a.ledger.published, ...b.ledger.published].map((ref) => ref.sha256).sort());
    expect(a.lines.join("")).not.toContain("failed");

    cache.stored = null;
    cache.objects.delete(slotObject(a.repo, 6));
    expect(await a.exchange()).toMatchObject({ pushed: 0 });
    expect(listed(a.repo, 6)).toEqual(a.ledger.published.map((ref) => ref.sha256));
    const c = box(idFor(1), a.repo);
    await c.exchange();
    expect(held(c.pool, mine)).toEqual(mine);
  });

  it("retries a request the cache fails, and keeps what it could not publish for the next round", async () => {
    const a = box(idFor(8));
    const items = computed(a.pool, ".spec-cache", 2);
    let failing = 2;
    cache.intercept = (line) => line.startsWith("PUT") && failing-- > 0 ? 503 : undefined;
    const before = cache.log.length;
    expect(await a.exchange(items)).toMatchObject({ pushed: 1 });
    expect(packRequests(before, "PUT", a.ledger.published)).toHaveLength(3);
    expect(a.lines.join("")).not.toContain("failed");

    const more = computed(a.pool, ".spec-cache", 2);
    cache.intercept = (line) => line.startsWith("PUT") ? 503 : undefined;
    expect(await a.exchange(more)).toMatchObject({ pushed: 0 });
    expect(a.ledger.fresh).toEqual(more);
    expect(a.lines.at(-1)).toMatch(/1 request\(s\) failed \(PUT HTTP 503\); the next round retries/);
    cache.intercept = null;
    expect(await a.exchange()).toMatchObject({ pushed: 1 });
    expect(a.ledger).toMatchObject({ fresh: [], published: [{ entries: 2 }, { entries: 2 }] });
  }, 60_000);

  it("stops at its deadline: no request starts after it, and one in flight is cut off", async () => {
    const a = box(idFor(10));
    const items = computed(a.pool, ".spec-cache", 2);
    const before = cache.log.length;
    expect(await a.exchange(items, "rw", Date.now() - 1)).toMatchObject({ pushed: 0, pulled: 0, ledger: { fresh: items, published: [] } });
    expect(cache.log.slice(before)).toEqual([]);
    expect(a.lines).toEqual([]);

    cache.delayMs = 20_000;
    const began = Date.now();
    expect(await a.exchange([], "rw", began + 500)).toMatchObject({ pushed: 0, ledger: { fresh: items, published: [] } });
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(cache.log.slice(before)).toHaveLength(1);
    expect(a.lines).toEqual([expect.stringContaining("stopped at its deadline")]);
    cache.delayMs = 0;
    expect(await a.exchange()).toMatchObject({ pushed: 1, ledger: { fresh: [] } });
  }, 60_000);

  it("merges a box's small packs into one, so a slot lists a few packs however many rounds published", async () => {
    const a = box(idFor(11));
    const early = box(idFor(12), a.repo);
    const items: string[] = [];
    for (let round = 0; round < 7; round++) {
      items.push(...computed(a.pool, ".spec-cache", 1));
      await a.exchange(items.slice(-1));
    }
    const small = a.ledger.published;
    expect(listed(a.repo, 11)).toHaveLength(7);
    await early.exchange();
    items.push(...computed(a.pool, ".spec-cache", 1));
    expect(await a.exchange(items.slice(-1))).toMatchObject({ pushed: 1 });
    expect(a.ledger.published).toMatchObject([{ entries: 8 }]);
    expect(listed(a.repo, 11)).toEqual([a.ledger.published[0]!.sha256]);
    expect(a.lines.at(-1)).toContain("merged 8 small packs into one");

    const late = box(idFor(13), a.repo);
    expect(await late.exchange()).toMatchObject({ pulled: 1 });
    expect(held(late.pool, items)).toEqual(items);
    expect(await early.exchange()).toMatchObject({ pulled: 1 });
    expect(held(early.pool, items)).toEqual(items);
    const before = cache.log.length;
    expect(await a.exchange()).toMatchObject({ pulled: 0, pushed: 0 });
    expect(await a.exchange()).toMatchObject({ pulled: 0, pushed: 0 });
    expect(cache.log.slice(before).filter((line) => line.startsWith("PUT") || [...small, ...a.ledger.published].some((ref) => line.includes(ref.sha256)))).toEqual([]);

    a.ledger = { ...a.ledger, published: [...small, ...a.ledger.published] };
    await a.exchange();
    expect(a.ledger.published).toMatchObject([{ entries: 8 }]);
  }, 120_000);

  it("keeps a slot bounded: it lists the newest packs only, and a slot body past the limit is not read", async () => {
    const a = box(idFor(14));
    const refs = (count: number, prefix: string, ageMs: number) => Array.from({ length: count }, (_, i) =>
      ({ sha256: `${prefix}${String(i).padStart(64 - prefix.length, "0")}`, bytes: 100, entries: 1, at: new Date(Date.now() - ageMs - i * 1000).toISOString() }));
    const crowded = refs(600, "aa", DAY_MS);
    cache.objects.set(slotObject(a.repo, 14), Buffer.from(JSON.stringify({ v: 1, packs: crowded })));
    const huge = refs(12_000, "bb", DAY_MS);
    cache.objects.set(slotObject(a.repo, 15), Buffer.from(JSON.stringify({ v: 1, packs: huge })));
    expect(cache.objects.get(slotObject(a.repo, 15))!.length).toBeGreaterThan(1024 * 1024);
    const before = cache.log.length;
    await a.exchange(computed(a.pool, ".spec-cache", 1));
    const now = listed(a.repo, 14);
    expect(now).toHaveLength(512);
    expect(now).toContain(a.ledger.published[0]!.sha256);
    expect(now).toContain(crowded[0]!.sha256);
    expect(now).not.toContain(crowded[511]!.sha256);
    expect(packRequests(before, "GET", huge)).toEqual([]);
    expect(packRequests(before, "GET", crowded.slice(512))).toEqual([]);
    expect(Object.keys(a.ledger.imported)).toHaveLength(512);
    expect(a.lines.join("")).not.toContain("failed");
  }, 120_000);

  it("republishes the results still in use when their pack ages out, so they stay shared past 30 days", async () => {
    const a = box(idFor(2));
    const items = computed(a.pool, ".spec-cache", 3);
    await a.exchange(items);
    const old = a.ledger.published[0]!;
    const [cold, ...hot] = items;
    const longAgo = new Date(Date.now() - 20 * DAY_MS);
    fs.utimesSync(path.join(a.pool, cold!), longAgo, longAgo);
    a.ledger = { ...a.ledger, published: [{ ...old, at: new Date(Date.now() - 31 * DAY_MS).toISOString() }] };
    expect(await a.exchange()).toMatchObject({ pushed: 1 });
    expect(a.ledger.published).toMatchObject([{ entries: 2 }]);
    expect(listed(a.repo, 2)).toEqual([a.ledger.published[0]!.sha256]);
    const reader = box(idFor(4), a.repo);
    await reader.exchange();
    expect(held(reader.pool, items)).toEqual(hot);

    const before = cache.log.length;
    a.ledger = { ...a.ledger, published: [{ ...old, at: new Date(Date.now() - 31 * DAY_MS).toISOString() }, ...a.ledger.published] };
    expect(await a.exchange()).toMatchObject({ pushed: 0 });
    expect(packRequests(before, "GET", [old])).toEqual([]);
    expect(a.ledger.published).toMatchObject([{ entries: 2 }]);

    const kept = a.ledger.published[0]!;
    a.ledger = { ...a.ledger, published: [{ ...kept, at: new Date(Date.now() - 31 * DAY_MS).toISOString() }] };
    expect(await a.exchange()).toMatchObject({ pushed: 1 });
    await a.exchange();
    expect(a.ledger.published).toEqual([{ ...kept, at: expect.any(String) }]);
    expect(Date.now() - Date.parse(a.ledger.published[0]!.at)).toBeLessThan(DAY_MS);
    expect(listed(a.repo, 2)).toEqual([kept.sha256]);
  });

  it("a read-only box imports and never writes, and holds no list of results to publish", async () => {
    const a = box(idFor(2));
    const reader = box(idFor(4), a.repo);
    const shared = computed(a.pool, ".spec-cache", 2);
    await a.exchange(shared);
    const own = computed(reader.pool, ".spec-cache", 2);
    const before = cache.log.length;
    const result = await reader.exchange(own, "r");
    expect(result).toMatchObject({ pulled: 1, pushed: 0, pushedBytes: 0 });
    expect(cache.log.slice(before).filter((line) => !line.startsWith("GET") && !line.startsWith("POST /v8/artifacts?"))).toEqual([]);
    expect(held(reader.pool, shared)).toEqual(shared);
    expect(reader.ledger).toMatchObject({ fresh: [], published: [] });
  });

  it("the cache worker serves the read and write tokens whatever the box secret holds, and a box whose token it refuses stops asking", async () => {
    const status = async (token: string, CACHE_BOX_TOKEN: string | undefined) =>
      (await worker(new Request("https://cache.test/v8/artifacts/status", { headers: { Authorization: `Bearer ${token}` } }), { ...cache.env!, CACHE_BOX_TOKEN })).status;
    const secrets = [TOKENS.box, undefined, "", "too-short", `${TOKENS.box}\n`, TOKENS.read, TOKENS.write];
    expect(await Promise.all(secrets.map(async (secret) => [await status(TOKENS.read, secret), await status(TOKENS.write, secret), await status(TOKENS.box, secret)])))
      .toEqual([[200, 200, 200], ...secrets.slice(1).map(() => [200, 200, 401])]);

    const unknown = "unknown-".padEnd(48, "u");
    expect(await refused({ apiUrl: cache.url, token: TOKENS.box })).toBe(false);
    expect(await refused({ apiUrl: cache.url, token: unknown })).toBe(true);
    const pool = temp();
    const fresh = computed(pool, ".spec-cache", 1);
    const before = cache.log.length;
    const result = await exchange({ apiUrl: cache.url, token: unknown, mode: "rw" }, { key: "repo", platformClass: CLASS, pool }, { ...emptyLedger, fresh });
    expect(result).toMatchObject({ pushed: 0, ledger: { fresh }, trouble: "the cache turned this box's token away (HTTP 401)" });
    expect(cache.log.slice(before)).toHaveLength(1);
    cache.intercept = () => 503;
    expect(await refused({ apiUrl: cache.url, token: TOKENS.box })).toBe(false);
    expect(await refused({ apiUrl: "http://127.0.0.1:9", token: TOKENS.box })).toBe(false);
  });
  it("drops a fresh entry larger than a pack without publishing it", async () => {
    const a = box(idFor(5));
    const items = computed(a.pool, ".spec-cache", 1);
    fs.truncateSync(path.join(a.pool, items[0]!), 64 * 1024 * 1024);
    expect(await a.exchange(items)).toMatchObject({ pushed: 0, rejected: 0, ledger: { fresh: [] } });
  });

});
