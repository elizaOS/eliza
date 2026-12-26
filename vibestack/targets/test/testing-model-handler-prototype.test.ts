import { describe, expect, it } from "vitest";
import { runModel } from "../../testing/mbt.ts";

describe("model handler lookup", () => {
  const oracle = {
    initial: { count: 0 },
    enabled: () => true,
    step: (state: { count: number }) => state,
    parseState: (raw: unknown) => (raw && typeof raw === "object" ? (raw as { count: number }) : undefined),
    parseEvent: (raw: unknown) =>
      raw && typeof raw === "object" && typeof (raw as { type?: unknown }).type === "string"
        ? (raw as { type: string })
        : undefined,
  };
  const adapter = { setup: () => undefined, events: { open: () => {} }, assertState: () => {} };

  it("does not borrow a handler from the prototype", async () => {
    await expect(
      runModel(oracle as never, adapter as never, { events: [{ type: "toString" }] } as never),
    ).rejects.toThrow('No handler registered for event type "toString"');
    const report = await runModel(oracle as never, adapter as never, { events: [{ type: "open" }] } as never);
    expect(report.steps).toBeGreaterThan(0);
  });
});
