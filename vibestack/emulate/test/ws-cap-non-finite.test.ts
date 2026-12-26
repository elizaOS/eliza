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

test("a non-finite frame cap falls back to the default instead of disabling the cap", () => {
  const { socket, writes } = fakeSocket();
  acceptWebSocket(req, socket as never, { maxFrameBytes: Number.NaN, maxBufferBytes: Number.NaN });
  // Masked text frame declaring a 2 MiB payload (over the 1 MiB default cap).
  const header = Buffer.from([0x81, 0xff, 0, 0, 0, 0, 0, 0x20, 0, 0, 1, 2, 3, 4]);
  socket.emit("data", header);
  const frame = writes.at(-1)!;
  expect(frame[0]).toBe(0x88);
  expect(frame.readUInt16BE(2)).toBe(1009);
});
