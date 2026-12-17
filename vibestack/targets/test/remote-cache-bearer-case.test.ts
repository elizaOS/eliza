import { describe, expect, it } from "vitest";
import { fetch } from "../../remote-cache.ts";

const env = {
  CACHE_BUCKET: { get: async () => null, head: async () => null, put: async () => null },
  CACHE_READ_TOKEN: "read-token-0123456789-0123456789",
  CACHE_WRITE_TOKEN: "write-token-0123456789-012345678",
};
const status = (authorization: string) =>
  fetch(new Request("https://cache.example/v8/artifacts/status", { headers: { Authorization: authorization } }), env);

describe("remote cache bearer scheme case", () => {
  it("reads the bearer scheme in any case", async () => {
    expect((await status(`Bearer ${env.CACHE_READ_TOKEN}`)).status).toBe(200);
    expect((await status(`bearer ${env.CACHE_READ_TOKEN}`)).status).toBe(200);
    expect((await status(`BEARER ${env.CACHE_WRITE_TOKEN}`)).status).toBe(200);
  });
  it("still refuses a wrong token and another scheme", async () => {
    expect((await status("bearer wrong-token-0123456789-0123456")).status).toBe(401);
    expect((await status(`Basic ${env.CACHE_READ_TOKEN}`)).status).toBe(401);
  });
});
