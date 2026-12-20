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
  it("imports no pack a slot dates far in the future, and still one a skewed clock dates an hour ahead", async () => {
    const pool = fs.mkdtempSync(path.join(os.tmpdir(), "vs-future-ref-"));
    dirs.push(pool);
    process.env.BOAT_ID = "box-future-ref";
    const slot = slotKey("repo", "cls", "keyed", 0);
    const future = "a".repeat(64);
    const skewed = "b".repeat(64);
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const packs = [
      { sha256: future, bytes: 100, entries: 1, at: at(2 * 24 * 60 * 60_000) },
      { sha256: skewed, bytes: 100, entries: 1, at: at(60 * 60_000) },
    ];
    const calls: string[] = [];
    globalThis.fetch = (async (url: string, init?: { method?: string }) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (init?.method === "POST") return new Response(JSON.stringify({ [slot]: {} }), { status: 200 });
      if (url.includes(slot)) return new Response(JSON.stringify({ v: 1, packs }), { status: 200 });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const result = await exchange(
      { apiUrl: "https://cache.example", token: "reader", mode: "r" },
      { key: "repo", platformClass: "cls", pool },
      emptyLedger,
    );
    expect(result.pulled).toBe(0);
    expect(calls.some((call) => call.includes(future))).toBe(false);
    expect(calls.some((call) => call.includes(skewed))).toBe(true);
  });
});
