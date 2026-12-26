// spec/console/index.md, "Story: Reach my running agent only from my own console"
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { socketRequest } from "../src/dev/agent-socket.vibe";

async function answerWith(frame: unknown) {
  const directory = mkdtempSync(join(tmpdir(), "eliza-console-socket-"));
  const socket = join(directory, "agent.sock");
  const server = createServer((connection) => {
    connection.once("data", () => connection.end(`${JSON.stringify(frame)}\n`));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  try {
    return await socketRequest(socket, { id: "1", method: "http_request", payload: { path: "/ping", method: "GET", headers: {} } });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
}

it("answers 502 for an agent reply whose bodyBase64 is not base64 (spec/console/index.md, \"Story: Reach my running agent only from my own console\")", async () => {
  const invalid = await answerWith({ ok: true, result: { status: 200, headers: { "content-type": "text/plain" }, bodyBase64: "!!!not-base64!!!" } });
  expect(invalid).toEqual({ status: 502, headers: {}, body: "" });

  const valid = await answerWith({ ok: true, result: { status: 200, headers: { "content-type": "text/plain" }, bodyBase64: Buffer.from("pong", "utf8").toString("base64") } });
  expect(valid).toEqual({ status: 200, headers: { "content-type": "text/plain" }, body: "pong" });
});
