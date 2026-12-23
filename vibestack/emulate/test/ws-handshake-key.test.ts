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

test("handshake key that is not a base64 16-byte nonce is rejected with 400", () => {
  for (const key of ["x", "aGVsbG8="]) {
    const { socket, writes } = fakeSocket();
    const req = { headers: { "sec-websocket-key": key } } as never;
    expect(() => acceptWebSocket(req, socket as never)).toThrow(/Sec-WebSocket-Key/);
    expect(writes[0]!.toString()).toContain("400 Bad Request");
  }
  const { socket, writes } = fakeSocket();
  const req = { headers: { "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } } as never;
  acceptWebSocket(req, socket as never);
  expect(writes[0]!.toString()).toContain("101 Switching Protocols");
});
