import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { socketRequest } from "../src/dev/agent-socket.vibe";

test("no agent socket header forwards whose value is not text", async () => {
  const socket = join(mkdtempSync(join(tmpdir(), "run349b-")), "agent.sock");
  const replies = [
    { ok: true, result: { status: 200, headers: { "content-type": { odd: true } }, body: "hi" } },
    { ok: true, result: { status: 200, headers: { "content-type": "text/plain" }, body: "hi" } },
  ];
  const server = createServer((connection) => {
    connection.once("data", () => connection.end(`${JSON.stringify(replies.shift())}\n`));
  });
  await new Promise<void>((done) => server.listen(socket, done));
  try {
    expect((await socketRequest(socket, {})).headers).toEqual({});
    expect((await socketRequest(socket, {})).headers).toEqual({ "content-type": "text/plain" });
  } finally {
    server.close();
  }
});
