import { EventEmitter } from "node:events";
import { expect, test } from "vitest";
import { acceptWebSocket } from "../server.ts";

function fakeSocket() {
  const socket = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const writes: Buffer[] = [];
  socket.destroyed = false;
  socket.write = (chunk: Buffer | string) => { writes.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true; };
  socket.end = () => {};
  socket.destroy = () => { socket.destroyed = true; };
  return { socket, writes };
}
const req = { headers: { "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } } as never;

test("close frame stays within the 125-byte control limit with a sendable code", () => {
  const { socket, writes } = fakeSocket();
  const ws = acceptWebSocket(req, socket as never);
  ws.close(70000, "x".repeat(200));
  const frame = writes.at(-1)!;
  expect(frame[0]).toBe(0x88);
  expect(frame[1]).toBeLessThanOrEqual(125);
  expect(frame.readUInt16BE(2)).toBe(1000);
});
