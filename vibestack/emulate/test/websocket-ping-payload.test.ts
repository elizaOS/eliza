import { PassThrough } from "node:stream";
import { expect, test } from "vitest";
import { acceptWebSocket } from "../server.ts";

test("ping refuses a payload over the 125-byte control-frame limit", () => {
  const socket = new PassThrough();
  const written: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => written.push(chunk));
  const req = { headers: { "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } };
  const ws = acceptWebSocket(req as never, socket as never);
  expect(() => ws.ping(Buffer.alloc(126))).toThrow(/at most 125 bytes/);
  ws.ping(Buffer.alloc(125));
  const frames = Buffer.concat(written);
  // Handshake ends with a blank line; the only frame after it is the 125-byte ping.
  const frameStart = frames.indexOf("\r\n\r\n") + 4;
  expect(frames[frameStart]).toBe(0x89);
  expect(frames[frameStart + 1]).toBe(125);
  socket.destroy();
});
