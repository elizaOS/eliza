import { describe, expect, it } from "vitest";
import { classify } from "../../gen/classify.ts";

describe("spec role names", () => {
  it("refuses a rule named only always instead of leaving it unchecked", () => {
    const state = { kind: "const", name: "State" };
    const funs = [{ name: "always" }, { name: "go" }];
    const sig = (d: { name: string }) => d.name === "always"
      ? { params: [{ name: "state", type: state }], result: { kind: "bool" } }
      : { params: [{ name: "state", type: state }], result: state };
    const types = { shape: (t: { name?: string; kind: string }) => t.name ?? t.kind, resolve: (t: unknown) => t, fields: () => [], holdsSet: () => false };
    expect(() => classify(funs, state, sig, types as never, [])).toThrow("always: write `always` rules as alwaysSomething");
  });
});
