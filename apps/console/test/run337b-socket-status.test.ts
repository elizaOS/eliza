import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { socketRequest } from "../src/dev/agent-socket.vibe";

test("a reply with no readable status answers 502", async () => {
  const dir = mkdtempSync(join(tmpdir(), "console-socket-"));
  const path = join(dir, "agent.sock");
  const server = createServer((connection) => {
    connection.once("data", () => connection.end(JSON.stringify({ ok: true, result: { headers: {}, body: "hi" } }) + "\n"));
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    const answer = await socketRequest(path, { ping: true });
    expect(answer.status).toBe(502);
    expect(answer.body).toBe("hi");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
