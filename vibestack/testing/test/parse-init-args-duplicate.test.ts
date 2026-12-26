import { describe, expect, it } from "vitest";
import { parseInitArgs } from "../../commands.ts";

describe("parseInitArgs", () => {
  it("refuses a second --lang or --mode instead of silently taking the last", () => {
    expect(() => parseInitArgs(["--lang", "ts", "--lang=rust"])).toThrow(/--lang given twice/);
    expect(() => parseInitArgs(["--mode", "vibelang", "--mode=typescript"])).toThrow(/--mode given twice/);
    expect(parseInitArgs(["--lang", "ts"]).options.lang).toBe("ts");
  });
});
