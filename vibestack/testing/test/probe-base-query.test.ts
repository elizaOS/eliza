import { expect, test } from "vitest";
import { verifyDeploymentEndpoints } from "../../alchemy.ts";

test("a probe resolves under a base spelled with a query or fragment", async () => {
  for (const baseUrl of ["https://deploy.test/app?preview=1", "https://deploy.test/app#top"]) {
    const seen: string[] = [];
    const fetchFn = (async (url: string) => {
      seen.push(String(url));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const receipt = await verifyDeploymentEndpoints(baseUrl, [{ path: "health" }], { fetch: fetchFn, maxAttempts: 1 });
    expect(receipt.ok).toBe(true);
    expect(seen).toEqual(["https://deploy.test/app/health"]);
  }
});
