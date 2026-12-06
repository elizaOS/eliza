// spec/computerUse/index.md, "Story: Control an authorized computer session"
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listNativeDirectory, resolveCanonicalPath, sendCdpCommand } from "../src/platform-native.ts";

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

async function startClosingWsServer(): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const server = http.createServer();
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + WS_MAGIC).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.once("data", () => {
      socket.end(Buffer.from([0x88, 0x00]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${address.port}/devtools/page/test`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

describe('platform-native path canonicalization, directory listing, and CDP transport (spec/computerUse/index.md, "Story: Control an authorized computer session")', () => {
  it("resolves symlinked ancestors for deeply nested non-existent target paths", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "computeruse-canon-"));
    try {
      const targetDir = path.join(root, "real-target");
      const linkDir = path.join(root, "link-dir");
      await fsp.mkdir(targetDir);
      await fsp.symlink(targetDir, linkDir);
      const canonicalTarget = await fsp.realpath(targetDir);
      const nestedMissing = path.join(linkDir, "new-sub", "deeper", "note.txt");
      const resolved = await resolveCanonicalPath(nestedMissing);
      expect(resolved).toBe(path.join(canonicalTarget, "new-sub", "deeper", "note.txt"));
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects canonicalization errors (ELOOP, ENOTDIR) and dangling symlinks instead of returning unchecked paths", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "computeruse-canon-err-"));
    try {
      const loopA = path.join(root, "loop-a");
      const loopB = path.join(root, "loop-b");
      const plainFile = path.join(root, "plain.txt");
      const dangling = path.join(root, "dangling");
      await fsp.symlink(loopB, loopA);
      await fsp.symlink(loopA, loopB);
      await fsp.writeFile(plainFile, "data", "utf8");
      await fsp.symlink(path.join(root, "missing-dir", "target.txt"), dangling);

      await expect(resolveCanonicalPath(path.join(loopA, "note.txt"))).rejects.toMatchObject({ code: "ELOOP" });
      await expect(resolveCanonicalPath(path.join(plainFile, "child.txt"))).rejects.toMatchObject({ code: "ENOTDIR" });
      await expect(resolveCanonicalPath(dangling)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(resolveCanonicalPath(path.join(dangling, "child.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports symlinks to directories as directories with zero file size in listNativeDirectory", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "computeruse-list-"));
    try {
      const realDir = path.join(root, "real-folder");
      const linkedDir = path.join(root, "linked-folder");
      const plainFile = path.join(root, "sample.txt");
      await fsp.mkdir(realDir);
      await fsp.symlink(realDir, linkedDir);
      await fsp.writeFile(plainFile, "hello", "utf8");
      const entries = await listNativeDirectory(root);
      const linked = entries.find((entry) => entry.name === "linked-folder");
      const file = entries.find((entry) => entry.name === "sample.txt");
      expect(linked?.isDirectory).toBe(true);
      expect(linked?.size).toBe(0);
      expect(file?.isDirectory).toBe(false);
      expect(file?.size).toBe(5);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects sendCdpCommand when the WebSocket closes before returning a response", async () => {
    const wsServer = await startClosingWsServer();
    try {
      await expect(sendCdpCommand(wsServer.url, "DOM.getDocument")).rejects.toThrow(/closed before response/i);
    } finally {
      await wsServer.close();
    }
  });
});
