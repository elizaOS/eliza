import { describe, expect, it } from "vitest";
import { lineReader } from "../../remote/wire.ts";

describe("lineReader", () => {
  it("bounds no wire line by a length that is not whole", () => {
    for (const maxLength of [Number.NaN, Number.POSITIVE_INFINITY, -1, 2.5]) {
      const lines: string[] = [];
      lineReader((line) => lines.push(line), { maxLength })("abcd\n");
      expect(lines).toEqual(["abcd"]);
    }
    const lines: string[] = [];
    expect(() => lineReader((line) => lines.push(line), { maxLength: 3 })("abcd\n")).toThrow(/exceeds 3/);
    expect(lines).toEqual([]);
  });
});
