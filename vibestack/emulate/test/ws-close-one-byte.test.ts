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
function maskedFrame(first: number, payload: Buffer): Buffer {
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
  return Buffer.concat([Buffer.from([first, 0x80 | payload.byteLength]), mask, masked]);
}

test("one-byte close payload fails with 1002 instead of a normal close", () => {
  const { socket, writes } = fakeSocket();
  const closes: number[] = [];
  acceptWebSocket(req, socket as never, { onClose: (code) => { closes.push(code); } });
  socket.emit("data", maskedFrame(0x88, Buffer.from([0x03])));
  expect(closes).toEqual([1002]);
  const frame = writes.at(-1)!;
  expect(frame[0]).toBe(0x88);
  expect(frame.readUInt16BE(2)).toBe(1002);
});
