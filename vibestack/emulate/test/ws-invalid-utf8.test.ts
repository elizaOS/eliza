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

test("invalid UTF-8 text frame fails with 1007 instead of replacement characters", () => {
  const { socket, writes } = fakeSocket();
  const seen: string[] = [];
  acceptWebSocket(req, socket as never, { onText: (text) => { seen.push(text); } });
  socket.emit("data", maskedFrame(0x81, Buffer.from([0xc3, 0x28])));
  expect(seen).toEqual([]);
  const frame = writes.at(-1)!;
  expect(frame[0]).toBe(0x88);
  expect(frame.readUInt16BE(2)).toBe(1007);
});
