import { describe, expect, it } from "vitest";
import { requirementsFor } from "../project.ts";

describe("requirementsFor env", () => {
  it("settles each name once, with the set value winning", () => {
    const needs = requirementsFor([{ env: ["A", "A=1", "B=2", "B=3", "C", "C"] }], null);
    expect(needs.envNames).toEqual(["C"]);
    expect(needs.envValues).toEqual({ A: "1", B: "3" });
    const proto = requirementsFor([{ env: ["constructor", "toString", "__proto__=kept"] }], null);
    expect(proto.envNames).toEqual(["constructor", "toString"]);
    expect(Object.entries(proto.envValues)).toEqual([["__proto__", "kept"]]);
  });
});
