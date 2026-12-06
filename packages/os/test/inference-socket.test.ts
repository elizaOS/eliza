// spec/os/agentService/inference.md, "Story: Embed, speak and transcribe on my phone through my app alone"
import { Buffer } from "node:buffer";
import fsp from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { exchange, floatsFromBase64, floatsToBase64, HostUnreachable } from "../src/inference/socket.ts";

describe('on-device inference socket framing and base64 float decoding (spec/os/agentService/inference.md, "Story: Embed, speak and transcribe on my phone through my app alone")', () => {
  it("round-trips valid Float32Array samples and rejects non-canonical or malformed base64 payloads", () => {
    const samples = new Float32Array([0.25, -0.5, 1.5]);
    const encoded = floatsToBase64(samples);
    expect(Array.from(floatsFromBase64(encoded) ?? [])).toEqual([0.25, -0.5, 1.5]);
    expect(floatsFromBase64("AAAAA=")).toBeUndefined();
    expect(floatsFromBase64("AAAAAA=")).toBeUndefined();
    expect(floatsFromBase64("AAAAAA")).toBeUndefined();
    expect(floatsFromBase64("AAAAAB==")).toBeUndefined();
    expect(floatsFromBase64("")).toBeUndefined();
  });

  it("rejects response frames exceeding the 16 MiB inference frame limit immediately on the header", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "eliza-infer-sock-"));
    const sockPath = path.join(dir, "host.sock");
    const server = createServer((socket) => {
      socket.once("data", () => {
        const oversizedHead = Buffer.alloc(4);
        oversizedHead.writeInt32BE(16 * 1024 * 1024 + 1, 0);
        socket.end(oversizedHead);
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));
    try {
      await expect(exchange(sockPath, { op: "capabilities" })).rejects.toThrow(HostUnreachable);
      await expect(exchange(sockPath, { op: "capabilities" })).rejects.toThrow(/oversized frame/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("accepts a well-formed JSON frame over a local socket", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "eliza-infer-ok-"));
    const sockPath = path.join(dir, "host.sock");
    const server = createServer((socket) => {
      socket.once("data", () => {
        const body = Buffer.from(JSON.stringify({ ok: true, synthesis: true, transcription: false }), "utf8");
        const head = Buffer.alloc(4);
        head.writeInt32BE(body.length, 0);
        socket.end(Buffer.concat([head, body]));
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));
    try {
      const answer = await exchange(sockPath, { op: "capabilities" });
      expect(answer).toEqual({ ok: true, synthesis: true, transcription: false });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
