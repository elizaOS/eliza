import { describe, expect, it } from "vitest";
import { sendJson } from "../server.ts";

function fakeRes() {
  return {
    writableEnded: false,
    destroyed: false,
    headStatus: undefined as number | undefined,
    body: undefined as string | undefined,
    writeHead(status: number) { this.headStatus = status; },
    end(body?: string) { this.body = body; this.writableEnded = true; },
  };
}

describe("sendJson", () => {
  it("throws before committing headers when data cannot be serialized", () => {
    const res = fakeRes();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => sendJson(res as never, 200, circular)).toThrow();
    expect(res.headStatus).toBeUndefined();
    expect(res.writableEnded).toBe(false);
  });

  it("still sends serializable data", () => {
    const res = fakeRes();
    sendJson(res as never, 201, { ok: true });
    expect(res.headStatus).toBe(201);
    expect(res.body).toBe('{"ok":true}');
  });
});
