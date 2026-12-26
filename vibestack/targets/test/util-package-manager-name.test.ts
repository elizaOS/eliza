import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { packageManager } from "../../util.ts";
const pkg = (packageManagerField: unknown) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-pm-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ packageManager: packageManagerField, workspaces: [] }));
  return dir;
};
describe("packageManager", () => {
  it("reads a declared package manager past its padding, and none from a blank one", () => {
    expect(packageManager(pkg("  pnpm@9.0.0 ")).name).toBe("pnpm");
    expect(packageManager(pkg("")).name).toBe("npm");
    expect(packageManager(pkg("   ")).name).toBe("npm");
    expect(packageManager(pkg("@9.0.0")).name).toBe("npm");
    expect(packageManager(pkg(123)).name).toBe("npm");
  });
  it("still reads an ordinary declaration", () => {
    expect(packageManager(pkg("yarn@4.0.0")).name).toBe("yarn");
  });
});
