import { describe, expect, it } from "vitest";
import { isPrototype } from "../../qa/markup.ts";

describe("isPrototype", () => {
  it("recognises a prototype path written with backslashes", () => {
    expect(isPrototype("app\\prototype\\index.html")).toBe(true);
    expect(isPrototype("prototype\\index.html")).toBe(true);
    expect(isPrototype("app/prototype/index.html")).toBe(true);
    expect(isPrototype("app/prototypes/index.html")).toBe(false);
  });
});
