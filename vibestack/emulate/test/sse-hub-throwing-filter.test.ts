import type { ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { SseHub } from "../server.ts";

function fakeResponse(writes: string[]): ServerResponse {
  return {
    writableEnded: false,
    destroyed: false,
    on: () => undefined,
    writeHead: () => undefined,
    flushHeaders: () => undefined,
    write: (chunk: string) => {
      writes.push(chunk);
      return true;
    },
    destroy: () => undefined,
    end: () => undefined,
  } as unknown as ServerResponse;
}

describe("SseHub broadcast with a throwing filter", () => {
  it("drops the throwing client and still delivers to later clients", () => {
    const hub = new SseHub();
    const badWrites: string[] = [];
    const goodWrites: string[] = [];
    hub.connect(fakeResponse(badWrites), {
      filter: () => {
        throw new Error("boom");
      },
    });
    hub.connect(fakeResponse(goodWrites));
    expect(() => hub.broadcast({ data: "hello" })).not.toThrow();
    expect(hub.size).toBe(1);
    expect(goodWrites.join("")).toContain("data: hello");
  });
});
