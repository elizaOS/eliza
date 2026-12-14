// spec/console/index.md, "Story: Reach my running agent only from my own console"
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { socketRequest } from "../src/dev/agent-socket.vibe";

describe("console agent socket", () => {
  it("settles with 502 when the agent closes the socket without a reply line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "console-socket-"));
    const socket = join(dir, "agent.sock");
    const server = createServer((connection) => {
      connection.on("data", () => connection.end());
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    try {
      await expect(socketRequest(socket, { ping: true })).resolves.toEqual({ status: 502, headers: {}, body: "" });
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
