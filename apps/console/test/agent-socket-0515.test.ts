// spec/console/index.md, "Story: Reach my running agent only from my own console"
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { socketRequest } from "../src/dev/agent-socket.vibe";

async function replyOnce(frame: string) {
  const directory = mkdtempSync(join(tmpdir(), "eliza-console-socket-"));
  const socket = join(directory, "agent.sock");
  const server = createServer((connection) => {
    connection.once("data", () => connection.end(`${frame}\n`));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  try {
    return await socketRequest(socket, { id: "probe" });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
}

it("answers 502 when the agent reply frame or its result is not an object", async () => {
  await expect(replyOnce("null")).resolves.toEqual({ status: 502, headers: {}, body: "" });
  await expect(replyOnce(JSON.stringify({ ok: true, result: null }))).resolves.toEqual({ status: 502, headers: {}, body: "" });
});
