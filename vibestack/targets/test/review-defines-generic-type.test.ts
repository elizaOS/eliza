import { describe, expect, it } from "vitest";
import { defines } from "../../review.ts";

const rule = (code: string, defs: string[]) => ({ code, defs }) as Parameters<typeof defines>[0];

describe("defines generic sum type", () => {
  it("reads the variants of a plain sum type as before", () => {
    expect(defines(rule("type T = | A | B(int)", ["T"]))).toEqual(["T", "A", "B"]);
  });
  it("reads the variants of a sum type with type parameters", () => {
    expect(defines(rule("type Option[a] = | Some(a) | None", ["Option"]))).toEqual(["Option", "Some", "None"]);
    expect(defines(rule("type Pair[a, b] =\n  | Mk(a, b)\n  | Empty", ["Pair"]))).toEqual(["Pair", "Mk", "Empty"]);
    expect(defines(rule("type Alias[a] = int", ["Alias"]))).toEqual(["Alias"]);
  });
});
