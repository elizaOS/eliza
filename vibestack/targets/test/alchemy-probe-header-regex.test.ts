import { describe, expect, it } from "vitest";
import { verifyDeploymentEndpoints } from "../../alchemy.ts";

describe("verifyDeploymentEndpoints expectedHeaders", () => {
  it("tests a global pattern from the start on every probe", async () => {
    const pattern = /ok/g;
    const receipt = await verifyDeploymentEndpoints(
      "https://example.com",
      [
        { path: "/a", expectedHeaders: { "x-state": pattern } },
        { path: "/b", expectedHeaders: { "x-state": pattern } },
      ],
      {
        maxAttempts: 1,
        fetch: async () => new Response("ok", { status: 200, headers: { "x-state": "ok" } }),
      },
    );
    expect(receipt.ok).toBe(true);
    expect(receipt.probes.map((probe) => probe.ok)).toEqual([true, true]);
  });
  it("still fails a header the pattern does not match", async () => {
    const receipt = await verifyDeploymentEndpoints(
      "https://example.com",
      [{ path: "/a", expectedHeaders: { "x-state": /ok/g } }],
      {
        maxAttempts: 1,
        throwOnFailure: false,
        fetch: async () => new Response("no", { status: 200, headers: { "x-state": "no" } }),
      },
    );
    expect(receipt.ok).toBe(false);
  });
});
