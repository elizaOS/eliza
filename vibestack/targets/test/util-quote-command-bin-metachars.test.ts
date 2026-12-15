import { afterEach, describe, expect, it } from "vitest";
import { quoteCommandBin } from "../../util.ts";

const platform = process.platform;
afterEach(() => Object.defineProperty(process, "platform", { value: platform }));

describe("quoteCommandBin on Windows", () => {
  it("refuses a path holding a cmd metacharacter", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    for (const bin of ["C:\\tools|more\\node.exe", "C:\\a<b\\node.exe", "C:\\a;b\\node.exe", "C:\\a(b)\\node.exe", "C:\\a!b\\node.exe"])
      expect(quoteCommandBin(bin)).toBeUndefined();
  });
  it("still quotes a spaced path and passes a plain one", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(quoteCommandBin("C:\\Program Files\\node.exe")).toBe('"C:\\Program Files\\node.exe"');
    expect(quoteCommandBin("C:\\tools\\node.exe")).toBe("C:\\tools\\node.exe");
  });
});
