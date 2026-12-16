import { describe, expect, it } from "vitest";
import { parseCommandString } from "../../run.ts";

describe("parseCommandString", () => {
  it("refuses an empty quoted command instead of naming no program", () => {
    expect(parseCommandString('"" --flag')).toBeUndefined();
    expect(parseCommandString("KEY=value ''")).toBeUndefined();
  });
  it("keeps an empty quoted argument after a real command", () => {
    expect(parseCommandString('cmd ""')).toEqual({ command: "cmd", args: [""], env: {} });
  });
});
