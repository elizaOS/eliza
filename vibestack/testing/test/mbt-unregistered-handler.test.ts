import { expect, test } from "vitest";
import { runModel } from "../mbt.ts";

test("an event type inherited from Object.prototype has no handler", async () => {
  const oracle = {
    initial: 0,
    enabled: () => true,
    step: (state: number) => state + 1,
    parseState: (raw: unknown) => (typeof raw === "number" ? raw : undefined),
    parseEvent: (raw: unknown) =>
      raw && typeof raw === "object" && (raw as { type?: unknown }).type === "constructor"
        ? { type: "constructor" as const }
        : undefined,
  };
  await expect(
    runModel(
      oracle,
      {
        setup: () => undefined,
        events: { bump: () => {} } as never,
        assertState: () => {},
      },
      { events: [{ type: "constructor" }] },
    ),
  ).rejects.toThrow(/No handler registered for event type "constructor"/);
});
