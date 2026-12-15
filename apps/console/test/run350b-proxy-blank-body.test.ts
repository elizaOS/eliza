import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { proxied } from "../src/dev/proxy.egress.vibe";

test("a blank body proxies as no body", async () => {
  const socket = join(mkdtempSync(join(tmpdir(), "run350b-")), "agent.sock");
  let seen: { payload?: { body?: string; headers?: Record<string, string> } } = {};
  const server = createServer((connection) => {
    connection.once("data", (chunk) => {
      seen = JSON.parse(String(chunk));
      connection.end(`${JSON.stringify({ ok: true, result: { status: 200, headers: {}, body: "hi" } })}\n`);
    });
  });
  await new Promise<void>((done) => server.listen(socket, done));
  try {
    await proxied(socket, "token" as never, { path: "/x", method: "POST", body: "   " });
    expect(seen.payload?.body).toBeUndefined();
    expect(seen.payload?.headers?.["content-type"]).toBeUndefined();
  } finally {
    server.close();
  }
});
