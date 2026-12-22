import { describe, expect, it } from "vitest";
import { departure, type Found, type Oracle } from "../conformance.ts";

const oracle: Oracle<number, { type: string }> = {
  initial: 0,
  enabled: () => true,
  step: (state) => ({ state: state + 1, out: "done" }),
  parseState: (raw) => (typeof raw === "number" ? raw : undefined),
  parseEvent: (raw) =>
    raw !== null && typeof raw === "object" && (raw as { type?: unknown }).type === "go" ? { type: "go" } : undefined,
};
const found: Found<{ type: string }> = {
  spec: "s", source: "s", sender: false, events: [], journeys: [], shape: "scalar", outputShape: "scalar",
};

describe("departure with unserializable emitted effects", () => {
  it("reports a departure instead of throwing", () => {
    expect(departure(oracle, found, [{ state: 0 }, { event: { type: "go" }, out: undefined, state: 1 }]))
      .toEqual({ line: 2, why: "emitted effects differ from the spec" });
  });
  it("still accepts matching effects", () => {
    expect(departure(oracle, found, [{ state: 0 }, { event: { type: "go" }, out: "done", state: 1 }])).toBeUndefined();
  });
});
