import { describe, expect, it } from "vitest";
import { proofFileOf } from "../../units.ts";

describe("proofFileOf", () => {
  it("maps a spec source to its proof file", () => {
    expect(proofFileOf({ source: "spec/foo.md" })).toBe("spec/foo.proof.dfy");
  });
  it("does not leave an uppercase or extensionless source as its own proof file", () => {
    expect(proofFileOf({ source: "spec/Foo.MD" })).toBe("spec/Foo.proof.dfy");
    expect(proofFileOf({ source: "spec/foo" })).toBe("spec/foo.proof.dfy");
  });
});
