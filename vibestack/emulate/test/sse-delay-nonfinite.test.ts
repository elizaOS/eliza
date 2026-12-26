import { describe, expect, it } from "vitest";
import { createEmulatorServer, sendSseStream } from "../index.ts";

describe("sendSseStream delayMs", () => {
  it("drops a non-finite delay instead of overflowing setTimeout", async () => {
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.name);
    process.on("warning", onWarning);
    const srv = await createEmulatorServer<Record<string, never>>({
      createInitial: () => ({}),
      onRequest: async (_req, res) => {
        await sendSseStream(res, [{ data: { chunk: 1 } }], { delayMs: Number.POSITIVE_INFINITY });
      },
    });
    try {
      const res = await fetch(`${srv.origin}/sse`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('"chunk":1');
      expect(warnings).not.toContain("TimeoutOverflowWarning");
    } finally {
      process.off("warning", onWarning);
      await srv.stop();
    }
  });
});
