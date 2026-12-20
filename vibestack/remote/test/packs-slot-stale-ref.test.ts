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
  it("rewrites its slot when the listed pack carries a stale date, not only when the pack itself differs", async () => {
    const pool = fs.mkdtempSync(path.join(os.tmpdir(), "vs-slot-stale-"));
    dirs.push(pool);
    process.env.BOAT_ID = "box-slot-stale";
    const slot = slotKey("repo", "cls", "keyed", slotOf("box-slot-stale"));
    const sha256 = "a".repeat(64);
    const at = new Date().toISOString();
    const stale = new Date(Date.now() - 29 * 24 * 60 * 60_000).toISOString();
    let slotBody = JSON.stringify({ v: 1, packs: [{ sha256, bytes: 100, entries: 1, at: stale }] });
    let puts = 0;
    globalThis.fetch = (async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "POST") return new Response(JSON.stringify({ [slot]: {} }), { status: 200 });
      if (init?.method === "PUT" && url.includes(slot)) {
        puts++;
        slotBody = init.body ?? slotBody;
        return new Response(null, { status: 200 });
      }
      if (url.includes(slot)) return new Response(slotBody, { status: 200 });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    await exchange(
      { apiUrl: "https://cache.example", token: "writer", mode: "rw" },
      { key: "repo", platformClass: "cls", pool },
      { ...emptyLedger, box: "box-slot-stale", published: [{ sha256, bytes: 100, entries: 1, at, format: "keyed" as const }] },
    );
    expect(puts).toBe(1);
    expect(JSON.parse(slotBody).packs).toEqual([{ sha256, bytes: 100, entries: 1, at }]);
  });
});
