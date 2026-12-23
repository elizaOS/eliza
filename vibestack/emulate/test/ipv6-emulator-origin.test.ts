import { describe, expect, it } from "vitest";
import { createEmulatorServer, formatEmulatorOrigin, sendJson } from "../server.ts";

describe("IPv6 emulator origin", () => {
  it("brackets an IPv6 host so the origin parses as a URL", () => {
    expect(formatEmulatorOrigin("::1", 4321)).toBe("http://[::1]:4321");
    expect(new URL(formatEmulatorOrigin("fe80::1", 4321)).hostname).toBe("[fe80::1]");
    expect(formatEmulatorOrigin("[::1]", 4321)).toBe("http://[::1]:4321");
    expect(formatEmulatorOrigin("127.0.0.1", 4321)).toBe("http://127.0.0.1:4321");
    expect(formatEmulatorOrigin("localhost", 4321)).toBe("http://localhost:4321");
  });

  it("returns a parseable origin when listening on ::1", async () => {
    const srv = await createEmulatorServer<Record<string, never>>({
      options: { host: "::1" },
      createInitial: () => ({}),
      onRequest: (_req, res) => sendJson(res, 200, { ok: true }),
    });
    try {
      expect(srv.origin).toBe(`http://[::1]:${srv.port}`);
      expect(new URL(srv.origin).port).toBe(String(srv.port));
    } finally {
      await srv.stop();
    }
  });
});
