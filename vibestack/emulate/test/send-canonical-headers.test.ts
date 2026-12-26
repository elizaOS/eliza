import { expect, test } from "vitest";
import { sendHtml, sendJson, sendRedirect, sendSseStream } from "../server.ts";

function fakeRes() {
  const captured: { status?: number; head?: Record<string, string>; body?: string } = {};
  const res = {
    writableEnded: false,
    destroyed: false,
    writeHead(status: number, headers: Record<string, string>) { captured.status = status; captured.head = headers; },
    flushHeaders() {},
    write(chunk: string) { captured.body = (captured.body ?? "") + chunk; return true; },
    end(chunk?: string) { if (chunk) captured.body = chunk; },
    once() {},
    off() {},
  };
  return { res: res as never, captured };
}

test("extraHeaders cannot override the canonical content-type or location", async () => {
  const json = fakeRes();
  sendJson(json.res, 200, { ok: true }, { "Content-Type": "text/plain", "x-extra": "kept" });
  expect(json.captured.head?.["content-type"]).toBe("application/json; charset=utf-8");
  expect(json.captured.head?.["Content-Type"]).toBeUndefined();
  expect(json.captured.head?.["x-extra"]).toBe("kept");

  const html = fakeRes();
  sendHtml(html.res, 200, "<p>hi</p>", { "content-type": "application/json" });
  expect(html.captured.head?.["content-type"]).toBe("text/html; charset=utf-8");

  const redirect = fakeRes();
  sendRedirect(redirect.res, "/safe", { Location: "https://evil.test/" });
  expect(redirect.captured.head?.location).toBe("/safe");
  expect(redirect.captured.head?.Location).toBeUndefined();

  const sse = fakeRes();
  await sendSseStream(sse.res, [{ data: "hi" }], {
    extraHeaders: { "Content-Type": "text/plain", "Cache-Control": "public", Connection: "close" },
  });
  expect(sse.captured.head?.["content-type"]).toBe("text/event-stream; charset=utf-8");
  expect(sse.captured.head?.["cache-control"]).toBe("no-store");
  expect(sse.captured.head?.connection).toBe("keep-alive");
  expect(sse.captured.head?.["Content-Type"]).toBeUndefined();
});
