import { describe, expect, it } from "vitest";
import { parseInitArgs } from "../../commands.ts";

describe("init exclude", () => {
  it("refuses an exclude that names no directory", () => {
    expect(() => parseInitArgs(["--exclude", ",,"])).toThrow("init: --exclude requires");
    expect(parseInitArgs(["--exclude", "a, b"]).options.exclude).toEqual(["a", "b"]);
    expect(() => parseInitArgs(["--exclude", ",\u200b,"])).toThrow("init: --exclude requires");
    expect(parseInitArgs(["--exclude", "a,\u200b"]).options.exclude).toEqual(["a"]);
  });
});
