// spec/os/agentService/inference.md, "Only the app's own process is served, for an operation the host offers, within its frame limit and its model storage"
import { Buffer } from "node:buffer";
import { connect } from "node:net";

export class HostUnreachable extends Error {}

const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** @throws {never} */
export function socketPath(name: string): string {
  return name.startsWith("/") ? name : `\0${name}`;
}

function cancellationError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error("Inference request was cancelled", { cause: reason });
}

/** @throws {HostUnreachable} */
export function exchange(socket: string, request: object, signal?: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancellationError(signal.reason));
      return;
    }
    const body = Buffer.from(JSON.stringify(request), "utf8");
    const head = Buffer.alloc(4);
    head.writeInt32BE(body.length);
    const connection = connect({ path: socketPath(socket) });
    const responseHeader = Buffer.alloc(4);
    const parts: Buffer[] = [];
    let headerBytes = 0;
    let responseLength: number | undefined;
    let received = 0;
    let settled = false;
    const done = (fail: Error | undefined, value?: unknown) => {
      if (settled) return;
      settled = true;
      parts.length = 0;
      signal?.removeEventListener("abort", abort);
      connection.destroy();
      if (fail === undefined) resolve(value);
      else reject(fail);
    };
    const abort = () => done(cancellationError(signal?.reason ?? new HostUnreachable("cancelled")));
    signal?.addEventListener("abort", abort, { once: true });
    connection.on("connect", () => {
      if (!settled) connection.write(Buffer.concat([head, body]));
    });
    connection.on("data", (chunk: Buffer) => {
      if (settled) return;
      let offset = 0;
      if (responseLength === undefined) {
        offset = Math.min(responseHeader.length - headerBytes, chunk.length);
        headerBytes += chunk.copy(responseHeader, headerBytes, 0, offset);
        if (headerBytes < responseHeader.length) return;
        responseLength = responseHeader.readInt32BE(0);
        if (responseLength <= 0) return done(new HostUnreachable("the host answered an empty frame"));
        if (responseLength > MAX_FRAME_BYTES) return done(new HostUnreachable("the host answered an oversized frame"));
      }
      const part = chunk.subarray(offset, offset + responseLength - received);
      if (part.length > 0) {
        parts.push(part);
        received += part.length;
      }
      if (received < responseLength) return;
      const payload = parts.length === 1 ? parts[0] : Buffer.concat(parts, responseLength);
      try {
        done(undefined, JSON.parse(payload.toString("utf8")));
      } catch {
        done(new HostUnreachable("the host answered a frame that is not JSON"));
      }
    });
    connection.on("error", (error) => done(new HostUnreachable(error.message)));
    connection.on("close", () => done(new HostUnreachable("the host closed the connection without an answer")));
  });
}

/** @throws {never} */
export function floatsToBase64(samples: Float32Array): string {
  const bytes = Buffer.alloc(samples.length * 4);
  samples.forEach((sample, index) => bytes.writeFloatLE(sample, index * 4));
  return bytes.toString("base64");
}

/** @throws {never} */
export function floatsFromBase64(text: string): Float32Array | undefined {
  if (text.length === 0 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return undefined;
  const bytes = Buffer.from(text, "base64");
  if (bytes.length === 0 || bytes.length % 4 !== 0 || bytes.toString("base64") !== text) return undefined;
  const samples = new Float32Array(bytes.length / 4);
  for (let index = 0; index < samples.length; index++) samples[index] = bytes.readFloatLE(index * 4);
  return samples;
}
