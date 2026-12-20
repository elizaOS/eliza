import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyLedger, exchange, slotKey } from "../packs.ts";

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
  it("still reads a distinct pack a slot lists behind hundreds of copies of one newer pack", async () => {
    const pool = fs.mkdtempSync(path.join(os.tmpdir(), "vs-slot-duplicate-"));
    dirs.push(pool);
    process.env.BOAT_ID = "box-slot-duplicate";
    const slot = slotKey("repo", "cls", "keyed", 0);
    const older = "b".repeat(64);
    const newer = "a".repeat(64);
    const packs = [
      { sha256: older, bytes: 100, entries: 1, at: new Date(Date.now() - 24 * 60 * 60_000).toISOString() },
      ...Array.from({ length: 512 }, () => ({ sha256: newer, bytes: 100, entries: 1, at: new Date().toISOString() })),
    ];
    const calls: string[] = [];
    globalThis.fetch = (async (url: string, init?: { method?: string }) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (init?.method === "POST") return new Response(JSON.stringify({ [slot]: {} }), { status: 200 });
      if (url.includes(slot)) return new Response(JSON.stringify({ v: 1, packs }), { status: 200 });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    await exchange(
      { apiUrl: "https://cache.example", token: "reader", mode: "r" },
      { key: "repo", platformClass: "cls", pool },
      emptyLedger,
    );
    expect(calls.some((call) => call.includes(older))).toBe(true);
    expect(calls.some((call) => call.includes(newer))).toBe(true);
  });
});
