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
function maskedClose(code: number): Buffer {
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code, 0);
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
  return Buffer.concat([Buffer.from([0x88, 0x80 | payload.byteLength]), mask, masked]);
}

test("reserved or invalid close codes on the wire fail with 1002", () => {
  for (const code of [999, 1004, 1005, 1006, 1015, 1016, 2999, 5000]) {
    const { socket, writes } = fakeSocket();
    const closes: number[] = [];
    acceptWebSocket(req, socket as never, { onClose: (c) => { closes.push(c); } });
    socket.emit("data", maskedClose(code));
    expect(closes).toEqual([1002]);
    expect(writes.at(-1)!.readUInt16BE(2)).toBe(1002);
  }
});

test("valid close codes are still echoed", () => {
  for (const code of [1000, 1012, 3000, 4999]) {
    const { socket } = fakeSocket();
    const closes: number[] = [];
    acceptWebSocket(req, socket as never, { onClose: (c) => { closes.push(c); } });
    socket.emit("data", maskedClose(code));
    expect(closes).toEqual([code]);
  }
});
