import { expect, test } from "vitest";
import { parseRequest, PayloadTooLargeError } from "../server.ts";

function fakeReq(body: string) {
  return {
    method: "POST", url: "/x", headers: { "content-type": "text/plain" },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
  } as never;
}

test("a non-finite or negative body cap falls back to the default limit", async () => {
  const big = "x".repeat(1024 * 1024 + 1);
  await expect(parseRequest(fakeReq(big), { maxBodyBytes: Number.NaN })).rejects.toBeInstanceOf(PayloadTooLargeError);
  await expect(parseRequest(fakeReq(big), { maxBodyBytes: Number.POSITIVE_INFINITY })).rejects.toBeInstanceOf(PayloadTooLargeError);
  const parsed = await parseRequest(fakeReq("ok"), { maxBodyBytes: -1 });
  expect(parsed.rawBody).toBe("ok");
});
