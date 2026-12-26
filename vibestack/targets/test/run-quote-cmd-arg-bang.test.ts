import { describe, expect, it } from "vitest";
import { quoteCmdArg } from "../../run.ts";

describe("quoteCmdArg", () => {
  it("keeps a bang out of cmd.exe delayed expansion, like a percent", () => {
    expect(quoteCmdArg("!PATH!")).toBe('""^!"PATH"^!""');
    expect(quoteCmdArg("100%!")).toBe('"100"^%""^!""');
  });
  it("still passes a plain argument and quotes a spaced one", () => {
    expect(quoteCmdArg("plain")).toBe("plain");
    expect(quoteCmdArg("a b")).toBe('"a b"');
  });
});
