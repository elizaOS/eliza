import { describe, expect, it } from "vitest";
import { captureExchange } from "../verify.ts";

describe("captureExchange NaN body cap", () => {
  it("falls back to the default cap instead of reading unbounded", async () => {
    const big = "x".repeat(17 * 1024 * 1024);
    await expect(
      captureExchange({
        url: "https://example.invalid/",
        maxBodyBytes: Number.NaN,
        fetchImpl: async () => new Response(big, { headers: { "content-type": "text/plain" } }),
      }),
    ).rejects.toThrow(/exceeds maximum size/);
  });
});
