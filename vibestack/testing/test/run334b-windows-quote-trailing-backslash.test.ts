import { describe, expect, it } from "vitest";
import { quoteWindowsCommandBin } from "../../util.ts";

describe("quoteWindowsCommandBin trailing backslash", () => {
  it("doubles a trailing backslash inside the quotes", () => {
    expect(quoteWindowsCommandBin("C:\\Program Files\\tools\\")).toBe("\"C:\\Program Files\\tools\\\\\"");
    expect(quoteWindowsCommandBin("C:\\tools\\run.exe")).toBe("C:\\tools\\run.exe");
  });
});
