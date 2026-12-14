import { describe, expect, it } from "vitest";
import { parseCommandString } from "../../run.ts";

describe("parseCommandString quoting", () => {
  it("refuses an unterminated quote and an empty command", () => {
    expect(parseCommandString('node "unterminated')).toBeUndefined();
    expect(parseCommandString("node 'unterminated")).toBeUndefined();
    expect(parseCommandString('"" arg')).toBeUndefined();
  });
  it("still parses a quoted argument", () => {
    expect(parseCommandString('node "ok"')).toEqual({ command: "node", args: ["ok"], env: {} });
  });
});
