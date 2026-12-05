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
    const parts: Buffer[] = [];
    let received = 0;
    let settled = false;
    const done = (fail: Error | undefined, value?: unknown) => {
      if (settled) return;
      settled = true;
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
      parts.push(chunk);
      received += chunk.length;
      if (received < 4) return;
      const all = parts.length === 1 ? parts[0] : Buffer.concat(parts, received);
      const length = all.readInt32BE(0);
      if (length <= 0) return done(new HostUnreachable("the host answered an empty frame"));
      if (length > MAX_FRAME_BYTES) return done(new HostUnreachable("the host answered an oversized frame"));
      if (all.length < 4 + length) return;
      try {
        done(undefined, JSON.parse(all.subarray(4, 4 + length).toString("utf8")));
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
