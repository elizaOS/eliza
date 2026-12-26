import { describe, expect, it } from "vitest";
import { createEmulatorServer, sendJson } from "../server.ts";

describe("empty or malformed fault rules", () => {
  it("refuses a rules array that arms nothing instead of returning ok", async () => {
    const srv = await createEmulatorServer<Record<string, never>>({
      createInitial: () => ({}),
      onRequest: (_req, res) => sendJson(res, 200, { ok: true }),
    });
    const post = (body: unknown) =>
      fetch(`${srv.origin}/__control/fault`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      expect((await post({ rules: [] })).status).toBe(400);
      expect((await post({ rules: [42, "x", null] })).status).toBe(400);
      // A malformed entry must not leave the valid prefix armed.
      expect((await post({ rules: [{ path: "/v1/ping", status: 503 }, 42] })).status).toBe(400);
      const listed = (await (await fetch(`${srv.origin}/__control/fault`)).json()) as { armed: unknown[] };
      expect(listed.armed).toHaveLength(0);
      expect((await post({ rules: [{ path: "/v1/ping", status: 503 }] })).status).toBe(200);
    } finally {
      await srv.stop();
    }
  });
});
