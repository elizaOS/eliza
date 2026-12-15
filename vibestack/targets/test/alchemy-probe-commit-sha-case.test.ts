import { describe, expect, it } from "vitest";
import { verifyDeploymentEndpoints } from "../../alchemy.ts";

const fetchSha = (sha: string) => async () =>
  new Response("ok", { status: 200, headers: { "x-commit-sha": sha } });

describe("verifyDeploymentEndpoints commit SHA", () => {
  it("matches a SHA however its case is spelled", async () => {
    const receipt = await verifyDeploymentEndpoints(
      "https://example.com",
      [{ path: "/health", expectedCommitSha: " ABC1234DEF " }],
      { maxAttempts: 1, fetch: fetchSha("abc1234def5678") },
    );
    expect(receipt.ok).toBe(true);
  });
  it("still fails a different SHA", async () => {
    const receipt = await verifyDeploymentEndpoints(
      "https://example.com",
      [{ path: "/health", expectedCommitSha: "abc1234def" }],
      { maxAttempts: 1, throwOnFailure: false, fetch: fetchSha("FFF000111222") },
    );
    expect(receipt.ok).toBe(false);
  });
});
