import { describe, expect, it } from "vitest";
import { SseHub } from "../server.ts";

function fakeResponse(writes: string[]) {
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
    destroy: function (this: { destroyed: boolean }) {
      this.destroyed = true;
    },
    end: () => undefined,
  };
}

describe("SseHub.broadcast", () => {
  it("still delivers to later clients when an earlier filter throws", () => {
    const hub = new SseHub();
    const badWrites: string[] = [];
    const goodWrites: string[] = [];
    hub.connect(fakeResponse(badWrites) as never, {
      filter: () => {
        throw new Error("boom");
      },
    });
    hub.connect(fakeResponse(goodWrites) as never);
    expect(() => hub.broadcast({ id: "1", event: "msg", data: { text: "hi" } })).not.toThrow();
    expect(goodWrites.join("")).toContain("hi");
    expect(hub.size).toBe(1);
  });
});
