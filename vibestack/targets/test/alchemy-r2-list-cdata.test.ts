import { describe, expect, it } from "vitest";
import { createR2BucketClient } from "../../alchemy.ts";

describe("R2 S3 listKeys", () => {
  it("reads a key sent as a CDATA section literally", async () => {
    const xml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>` +
      `<Contents><Key><![CDATA[a&b.txt]]></Key></Contents>` +
      `<Contents><Key>plain&amp;x.txt</Key></Contents></ListBucketResult>`;
    const client = createR2BucketClient({
      kind: "s3", accountId: "acct", bucket: "bucket",
      accessKeyId: "key", secretAccessKey: "secret", maxRetries: 0,
      fetch: async () => new Response(xml, { status: 200 }),
    });
    expect(await client.listKeys("")).toEqual(["a&b.txt", "plain&x.txt"]);
  });
});
