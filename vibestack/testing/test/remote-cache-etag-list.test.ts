import { expect, test } from "vitest";
import { fetch } from "../../remote-cache.ts";

const env = {
  CACHE_READ_TOKEN: "r".repeat(32),
  CACHE_WRITE_TOKEN: "w".repeat(32),
  CACHE_BUCKET: {
    get: async () => null,
    head: async () => ({ size: 3, httpEtag: '"a,b"' }),
    put: async () => null,
  },
};

test("an If-None-Match list matches a star beside other tags and a tag holding a comma", async () => {
  for (const header of ['"other", *', '"a,b"', 'W/"a,b"']) {
    const response = await fetch(new Request("https://cache.test/v8/artifacts/abc123", {
      method: "HEAD",
      headers: { Authorization: `Bearer ${"r".repeat(32)}`, "If-None-Match": header },
    }), env);
    expect(response.status).toBe(304);
  }
  const miss = await fetch(new Request("https://cache.test/v8/artifacts/abc123", {
    method: "HEAD",
    headers: { Authorization: `Bearer ${"r".repeat(32)}`, "If-None-Match": '"other", "a"' },
  }), env);
  expect(miss.status).toBe(200);
});
