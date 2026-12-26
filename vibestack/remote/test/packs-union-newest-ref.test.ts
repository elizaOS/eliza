import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyLedger, exchange, slotKey, slotOf } from "../packs.ts";

const dirs: string[] = [];
const realFetch = globalThis.fetch;
const boatId = process.env.BOAT_ID;
afterEach(() => {
  globalThis.fetch = realFetch;
  if (boatId === undefined) delete process.env.BOAT_ID;
  else process.env.BOAT_ID = boatId;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("exchange", () => {
  it("lists a pack by the newest date any listing carries for it, not the first one seen", async () => {
    const pool = fs.mkdtempSync(path.join(os.tmpdir(), "vs-union-newest-"));
    dirs.push(pool);
    process.env.BOAT_ID = "box-union-newest";
    const slot = slotKey("repo", "cls", "keyed", slotOf("box-union-newest"));
    const shared = "a".repeat(64);
    const heldOnly = "b".repeat(64);
    const mineOnly = "c".repeat(64);
    const day = 24 * 60 * 60_000;
    const stale = new Date(Date.now() - 29 * day).toISOString();
    const fresh = new Date(Date.now() - day).toISOString();
    const now = new Date().toISOString();
    let slotBody = JSON.stringify({ v: 1, packs: [
      { sha256: shared, bytes: 100, entries: 1, at: fresh },
      { sha256: heldOnly, bytes: 100, entries: 1, at: fresh },
    ] });
    globalThis.fetch = (async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "POST") return new Response(JSON.stringify({ [slot]: {} }), { status: 200 });
      if (init?.method === "PUT" && url.includes(slot)) {
        slotBody = init.body ?? slotBody;
        return new Response(null, { status: 200 });
      }
      if (url.includes(slot)) return new Response(slotBody, { status: 200 });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    await exchange(
      { apiUrl: "https://cache.example", token: "writer", mode: "rw" },
      { key: "repo", platformClass: "cls", pool },
      { ...emptyLedger, box: "box-union-newest", published: [
        { sha256: shared, bytes: 100, entries: 1, at: stale, format: "keyed" as const },
        { sha256: mineOnly, bytes: 100, entries: 1, at: now, format: "keyed" as const },
      ] },
    );
    const listed = JSON.parse(slotBody).packs as { sha256: string; at: string }[];
    expect(listed.find((ref) => ref.sha256 === shared)?.at).toBe(fresh);
    expect(listed.map((ref) => ref.sha256).sort()).toEqual([shared, heldOnly, mineOnly].sort());
  });
});
