import { describe, expect, it } from "vitest";
import { SseHub } from "../server.ts";

function fakeRes() {
  return {
    writableEnded: false,
    destroyed: false,
    ended: false,
    on() {},
    writeHead() {},
    flushHeaders() {},
    write() { return true; },
    end() { this.ended = true; this.writableEnded = true; },
    destroy() { this.destroyed = true; },
  };
}

describe("SseHub.closeWhere", () => {
  it("keeps closing later clients when the predicate throws for one", () => {
    const hub = new SseHub();
    const first = fakeRes();
    const second = fakeRes();
    hub.connect(first as never, { meta: { id: "a" } });
    hub.connect(second as never, { meta: { id: "b" } });
    expect(() =>
      hub.closeWhere((meta) => {
        if (meta?.id === "a") throw new Error("boom");
        return true;
      }),
    ).not.toThrow();
    expect(second.ended).toBe(true);
    expect(first.ended).toBe(false);
    expect(hub.size).toBe(1);
  });
});
