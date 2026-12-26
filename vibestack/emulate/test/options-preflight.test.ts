import { expect, test } from "vitest";
import { createEmulatorServer, sendJson } from "../server.ts";

test("a non-preflight OPTIONS request reaches the emulator handler", async () => {
  let handled = 0;
  const running = await createEmulatorServer({
    createInitial: () => ({}),
    onRequest: async (req, res) => {
      handled += 1;
      sendJson(res, 200, { method: req.method });
    },
  });
  try {
    const plain = await fetch(`${running.origin}/thing`, { method: "OPTIONS" });
    expect(plain.status).toBe(200);
    expect(await plain.json()).toEqual({ method: "OPTIONS" });
    const preflight = await fetch(`${running.origin}/thing`, {
      method: "OPTIONS",
      headers: { origin: "http://example.test", "access-control-request-method": "GET" },
    });
    expect(preflight.status).toBe(204);
    expect(handled).toBe(1);
  } finally {
    await running.stop();
  }
});
