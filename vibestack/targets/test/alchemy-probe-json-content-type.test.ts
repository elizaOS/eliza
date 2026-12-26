import { describe, expect, it } from "vitest";
import { verifyDeploymentEndpoints } from "../../alchemy.ts";

const probe = (contentType: string) =>
  verifyDeploymentEndpoints("https://example.test", [{ path: "/health", expectedCommitSha: "abc1234" }], {
    maxAttempts: 1,
    throwOnFailure: false,
    fetch: async () =>
      new Response(JSON.stringify({ commitSha: "abc1234" }), { status: 200, headers: { "content-type": contentType } }),
  });

describe("verifyDeploymentEndpoints commit SHA", () => {
  it("reads the SHA from a JSON body whatever case the content type is spelled in", async () => {
    expect((await probe("Application/JSON; charset=utf-8")).ok).toBe(true);
    expect((await probe("application/vnd.api+json")).ok).toBe(true);
    expect((await probe("application/json")).ok).toBe(true);
  });
  it("does not treat a non-JSON body as JSON", async () => {
    expect((await probe("text/html")).ok).toBe(false);
    expect((await probe("application/jsonx")).ok).toBe(false);
  });
});
