import { describe, expect, it } from "vitest";
import { createEmulatorServer } from "../index.ts";

describe("preflight allow-headers", () => {
  it("falls back instead of writing a CRLF allow-headers value", async () => {
    const srv = await createEmulatorServer<Record<string, never>>({
      createInitial: () => ({}),
      preflightHeaders: () => "X-Test\r\nInjected: 1",
      onRequest: async () => {},
    });
    try {
      const res = await fetch(`${srv.origin}/thing`, {
        method: "OPTIONS",
        headers: { "access-control-request-headers": "X-Custom" },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-headers")).toBe("X-Custom");
      expect(res.headers.get("injected")).toBeNull();
    } finally {
      await srv.stop();
    }
  });
});
