import { describe, expect, it } from "vitest";
import { verifyDeploymentEndpoints } from "../../alchemy.ts";

describe("verifyDeploymentEndpoints finite guards", () => {
  it("probes instead of running zero attempts on a NaN maxAttempts", async () => {
    let calls = 0;
    const receipt = await verifyDeploymentEndpoints("https://example.invalid", [{ path: "/health" }], {
      maxAttempts: Number.NaN,
      timeoutMs: Number.NaN,
      fetch: async () => {
        calls += 1;
        return new Response("ok", { status: 200 });
      },
      sleep: async () => {},
    });
    expect(receipt.ok).toBe(true);
    expect(calls).toBe(1);
    expect(receipt.probes[0]?.attempts).toBe(1);
  });

  it("falls back to six attempts on an infinite maxAttempts", async () => {
    let calls = 0;
    const receipt = await verifyDeploymentEndpoints("https://example.invalid", [{ path: "/health" }], {
      maxAttempts: Number.POSITIVE_INFINITY,
      initialDelayMs: 0,
      maxDelayMs: Number.NaN,
      throwOnFailure: false,
      fetch: async () => {
        calls += 1;
        return new Response("down", { status: 503 });
      },
      sleep: async () => {},
    });
    expect(receipt.ok).toBe(false);
    expect(calls).toBe(6);
  });
});
