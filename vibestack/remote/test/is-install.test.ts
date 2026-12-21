import { describe, expect, it } from "vitest";
import { isInstall } from "../prepare.ts";

describe("install commands", () => {
  it("sees an install past the tool's own options", () => {
    expect(isInstall(["pnpm", "--dir", "tools", "install", "--frozen-lockfile"])).toBe(true);
    expect(isInstall(["npm", "--prefix", "tools", "ci"])).toBe(true);
    expect(isInstall(["npm", "ci"])).toBe(true);
    expect(isInstall(["yarn", "--cwd", "tools", "install"])).toBe(true);
    expect(isInstall(["yarn", "--cwd=tools"])).toBe(true);
    expect(isInstall(["yarn"])).toBe(true);
    expect(isInstall(["pnpm", "--dir", "tools", "run", "build"])).toBe(false);
    expect(isInstall(["npm", "--prefix", "install", "run", "build"])).toBe(false);
    expect(isInstall(["npm"])).toBe(false);
    expect(isInstall(["node", "install"])).toBe(false);
  });
});
