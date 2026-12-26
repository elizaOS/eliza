import { describe, expect, it } from "vitest";
import { lineReader } from "../../remote/wire.ts";

describe("lineReader byte limit", () => {
  it("bounds a line by its bytes, not its characters", () => {
    const lines: string[] = [];
    const errors: Error[] = [];
    const read = lineReader((line) => lines.push(line), { maxLength: 4, onOverflow: (error) => errors.push(error) });
    read("ab\n");
    read("\u00e9\u00e9\u00e9\n");
    expect(lines).toEqual(["ab"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("byte limit");
  });
});
