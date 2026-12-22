import { describe, expect, it } from "vitest";
import { captureExchange } from "../verify.ts";

describe("captureExchange timeoutMs", () => {
  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY, 1.5])(
    "does not throw a RangeError for timeoutMs %s",
    async (timeoutMs) => {
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      const exchange = await captureExchange({ url: "https://api.example.com/x", fetchImpl, timeoutMs });
      expect(exchange.response.status).toBe(200);
    },
  );
});
