import { describe, expect, it } from "vitest";
import { defines } from "../../review.ts";
const rule = (code: string, defs: string[]) => ({ code, defs }) as Parameters<typeof defines>[0];
describe("defines", () => {
  it("lists a name once when a variant repeats a definition or another variant", () => {
    expect(defines(rule("type T = | A | A | B(int)", ["T", "A"]))).toEqual(["T", "A", "B"]);
    expect(defines(rule("type T = | A | B", ["T"]))).toEqual(["T", "A", "B"]);
  });
});
