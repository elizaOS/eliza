import { expect, test } from "vitest";
import { sendBytes } from "../server.ts";

test("sendBytes keeps its exact content-type and content-length", () => {
  let head: Record<string, string> | undefined;
  let body: Buffer | undefined;
  const res = {
    writableEnded: false,
    destroyed: false,
    writeHead(_status: number, headers: Record<string, string>) { head = headers; },
    end(chunk: Buffer) { body = chunk; },
  };
  sendBytes(res as never, 200, Buffer.from("abc"), "image/png", {
    "Content-Length": "999",
    "content-type": "text/plain",
    "x-extra": "kept",
  });
  expect(head?.["content-length"]).toBe("3");
  expect(head?.["Content-Length"]).toBeUndefined();
  expect(head?.["content-type"]).toBe("image/png");
  expect(head?.["x-extra"]).toBe("kept");
  expect(body?.toString()).toBe("abc");
});
