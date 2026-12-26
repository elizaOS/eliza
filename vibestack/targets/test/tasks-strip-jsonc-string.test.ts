import { describe, expect, it } from "vitest";
import { stripJsonc } from "../../tasks.ts";

describe("stripJsonc trailing commas", () => {
  it("drops trailing commas outside strings", () => {
    expect(JSON.parse(stripJsonc('{"a": [1, 2,],}'))).toEqual({ a: [1, 2] });
  });
  it("keeps a comma-brace inside a string as its content", () => {
    expect(JSON.parse(stripJsonc('{"a": ",}",}'))).toEqual({ a: ",}" });
    expect(JSON.parse(stripJsonc('{"a": "x, ]"}'))).toEqual({ a: "x, ]" });
  });
});
