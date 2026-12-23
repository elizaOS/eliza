// spec/agent/client/runtimeClient.md, "A stream is sent at most once and only in its generation"; spec/agent/client/runtimeClient.md, "A request path starts with one slash and not two"
import { assert, describe, it } from "vitest";
import {
  createRuntimeJsonClient,
  RuntimeRequestError,
  type RuntimeJsonBridge,
  type RuntimeStreamFrame,
} from "../src/client/index.vibe";

const runningStatus = async () => ({ available: true, state: "running" as const });

describe("RuntimeJsonClient hardening", () => {
  it("aborts underlying stream connection on open timeout and closes late-resolving stream iterator", async () => {
    let seenSignal: AbortSignal | undefined;
    let iteratorReturned = 0;
    let resolveNext!: (result: IteratorResult<RuntimeStreamFrame>) => void;

    const bridge: RuntimeJsonBridge = {
      status: runningStatus,
      start: runningStatus,
      restart: runningStatus,
      request: async () => ({ status: 200, data: { ok: true } }),
      requestStream: (_input, signal) => {
        seenSignal = signal;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                new Promise<IteratorResult<RuntimeStreamFrame>>((resolve) => {
                  resolveNext = resolve;
                }),
              return: async () => {
                iteratorReturned += 1;
                return { done: true, value: undefined };
              },
            };
          },
        };
      },
    };

    const client = createRuntimeJsonClient({
      bridge: () => bridge,
      startupTimeoutMs: 200,
      pollMs: 10,
      requestTimeoutMs: 40,
    });

    const err = await client.stream("/api/stream", { hello: "world" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    resolveNext({ done: false, value: { kind: "head", status: 200, headers: {} } });
    await new Promise((r) => setTimeout(r, 15));

    assert.instanceOf(err, Error);
    assert.strictEqual(err.message, "TransportFailed");
    assert.isTrue(seenSignal?.aborted, "requestStream AbortSignal must be aborted on requestTimeoutMs");
    assert.isAtLeast(iteratorReturned, 1, "timed-out stream iterator must be closed via return()");
  });

  it("marks failed stream body as finished so subsequent next() or return() never re-polls or double-cancels", async () => {
    let nextCalls = 0;
    let returnCalls = 0;

    const bridge: RuntimeJsonBridge = {
      status: runningStatus,
      start: runningStatus,
      restart: runningStatus,
      request: async () => ({ status: 200, data: { ok: true } }),
      requestStream: () => ({
        [Symbol.asyncIterator]() {
          return {
            next: async (): Promise<IteratorResult<RuntimeStreamFrame>> => {
              nextCalls += 1;
              if (nextCalls === 1) return { done: false, value: { kind: "head", status: 200, headers: {} } };
              if (nextCalls === 2) return { done: false, value: { kind: "error" } };
              return { done: false, value: { kind: "chunk", data: new Uint8Array([1]) } };
            },
            return: async () => {
              returnCalls += 1;
              return { done: true, value: undefined };
            },
          };
        },
      }),
    };

    const client = createRuntimeJsonClient({
      bridge: () => bridge,
      startupTimeoutMs: 200,
      pollMs: 10,
      requestTimeoutMs: 500,
    });

    const stream = await client.stream("/api/stream", { a: 1 });
    const iter = stream.body[Symbol.asyncIterator]();
    const firstErr = await iter.next().then(
      () => undefined,
      (e: unknown) => e,
    );
    const afterErrNext = await iter.next();
    const afterErrReturn = await iter.return?.();

    assert.instanceOf(firstErr, Error);
    assert.strictEqual(firstErr.message, "TransportFailed");
    assert.deepStrictEqual(afterErrNext, { done: true, value: undefined });
    assert.deepStrictEqual(afterErrReturn, { done: true, value: undefined });
    assert.strictEqual(nextCalls, 2, "must not call wire.chunks.next() again after stream failed");
    assert.strictEqual(returnCalls, 1);
  });

  it("caps oversized non-2xx stream error bodies instead of reading unbounded chunks", async () => {
    let chunksServed = 0;
    const bigChunk = new Uint8Array(16 * 1024).fill(65);

    const bridge: RuntimeJsonBridge = {
      status: runningStatus,
      start: runningStatus,
      restart: runningStatus,
      request: async () => ({ status: 200, data: { ok: true } }),
      requestStream: () => ({
        [Symbol.asyncIterator]() {
          return {
            next: async (): Promise<IteratorResult<RuntimeStreamFrame>> => {
              if (chunksServed === 0) {
                chunksServed += 1;
                return { done: false, value: { kind: "head", status: 500, headers: {} } };
              }
              if (chunksServed <= 20) {
                chunksServed += 1;
                return { done: false, value: { kind: "chunk", data: bigChunk } };
              }
              return { done: false, value: { kind: "end" } };
            },
            return: async () => ({ done: true, value: undefined }),
          };
        },
      }),
    };

    const client = createRuntimeJsonClient({
      bridge: () => bridge,
      startupTimeoutMs: 200,
      pollMs: 10,
      requestTimeoutMs: 500,
    });

    const err = await client.stream("/api/stream", { a: 1 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.instanceOf(err, RuntimeRequestError);
    assert.strictEqual(err.status, 500);
    assert.isBelow(chunksServed, 12, "error body read must stop once byte cap is exceeded");
  });

  it("fails closed on opaque HTTP status 0, handles 205 Reset Content, and rejects DEL control characters in paths", async () => {
    const origFetch = globalThis.fetch;
    let mode: "opaque" | "reset" = "opaque";
    globalThis.fetch = (async () =>
      mode === "opaque"
        ? {
            status: 0,
            ok: false,
            headers: new Headers(),
            json: async () => null,
          }
        : {
            status: 205,
            ok: true,
            headers: new Headers(),
            json: async () => {
              throw new SyntaxError("Unexpected end of JSON input");
            },
          }) as unknown as typeof fetch;

    try {
      const client = createRuntimeJsonClient({
        httpBase: new URL("http://127.0.0.1:3000"),
        startupTimeoutMs: 200,
        pollMs: 10,
        requestTimeoutMs: 500,
      });

      const delErr = await client.request("/api/foo\u007fbar").then(
        () => undefined,
        (e: unknown) => e,
      );
      const opaqueErr = await client.request("/api/redirect").then(
        () => undefined,
        (e: unknown) => e,
      );
      mode = "reset";
      const resetRes = await client.request("/api/reset");

      assert.instanceOf(delErr, Error);
      assert.strictEqual(delErr.message, "InvalidPath");
      assert.instanceOf(opaqueErr, Error);
      assert.notInstanceOf(opaqueErr, RuntimeRequestError);
      assert.strictEqual(opaqueErr.message, "TransportFailed");
      assert.strictEqual(resetRes, null);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
