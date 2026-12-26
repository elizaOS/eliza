import { describe, expect, it } from "vitest";
import { canonical } from "../../conformance.ts";

describe("canonical", () => {
  it("tells undefined from null inside Map and Set", () => {
    expect(canonical(new Map([[undefined, 1]]), "scalar")).not.toBe(canonical(new Map([[null, 1]]), "scalar"));
    expect(canonical(new Map([["a", undefined]]), "scalar")).not.toBe(canonical(new Map([["a", null]]), "scalar"));
    expect(canonical(new Set([undefined]), "scalar")).not.toBe(canonical(new Set([null]), "scalar"));
    expect(canonical(new Set([undefined]), "scalar")).not.toBe(canonical(new Set(["undefined"]), "scalar"));
  });
});
