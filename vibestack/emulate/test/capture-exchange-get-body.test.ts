import { describe, expect, it } from "vitest";
import { captureExchange } from "../verify.ts";

function stubFetch(seen: { body?: unknown }): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    seen.body = init?.body;
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

describe("captureExchange request body recording", () => {
  it("does not record a body that GET/HEAD never sends", async () => {
    for (const method of ["GET", "HEAD"]) {
      const seen: { body?: unknown } = {};
      const capture = await captureExchange({
        method,
        url: "https://example.invalid/items",
        body: { q: 1 },
        fetchImpl: stubFetch(seen),
      });
      expect(seen.body).toBeUndefined();
      expect(capture.request.body).toBeUndefined();
    }
  });

  it("still records a body that POST sends", async () => {
    const seen: { body?: unknown } = {};
    const capture = await captureExchange({
      method: "POST",
      url: "https://example.invalid/items",
      body: { q: 1 },
      fetchImpl: stubFetch(seen),
    });
    expect(seen.body).toBe(JSON.stringify({ q: 1 }));
    expect(capture.request.body).toEqual({ q: 1 });
  });
});
