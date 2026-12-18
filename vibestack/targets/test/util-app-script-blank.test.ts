import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { appScript } from "../../util.ts";
const pkg = (scripts: Record<string, unknown>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-app-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts }));
  return dir;
};
describe("appScript", () => {
  it("does not run a blank script", () => {
    expect(appScript(pkg({ start: "   ", dev: "vite" }))).toBe("dev");
    expect(appScript(pkg({ start: "  " }))).toBeUndefined();
    expect(appScript(pkg({ dev: " " }))).toBeUndefined();
    expect(appScript(pkg({ start: 123, dev: "vite" }))).toBe("dev");
  });
  it("still picks start, then a non-studio dev", () => {
    expect(appScript(pkg({ start: "node .", dev: "vite" }))).toBe("start");
    expect(appScript(pkg({ dev: "vite" }))).toBe("dev");
    expect(appScript(pkg({ dev: "spec.ts studio" }))).toBeUndefined();
  });
});
