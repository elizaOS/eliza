import { describe, expect, it } from "vitest";
import { scriptOf } from "../project.ts";

describe("scriptOf", () => {
  it("names the program npx runs, not the package -p installs", () => {
    expect(scriptOf("npx", ["-p", "typescript", "tsc"])).toBe("tsc");
    expect(scriptOf("pnpx", ["--package", "typescript", "tsc", "--version"])).toBe("tsc");
    expect(scriptOf("npx", ["--package=typescript", "tsc"])).toBe("tsc");
    expect(scriptOf("npx", ["-y", "cowsay"])).toBe("cowsay");
    expect(scriptOf("npx", ["-p", "typescript"])).toBeNull();
  });
});
