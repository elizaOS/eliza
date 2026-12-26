import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { turboPassesChrome } from "../cli.ts";

describe("turboPassesChrome", () => {
  it("reads wildcard and negated globalPassThroughEnv patterns", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-turbo-"));
    try {
      const with_ = (config: unknown) => { fs.writeFileSync(path.join(dir, "turbo.json"), JSON.stringify(config)); return turboPassesChrome(dir); };
      expect(with_({ globalPassThroughEnv: ["CHROME*"] })).toBe(true);
      expect(with_({ globalPassThroughEnv: ["*"] })).toBe(true);
      expect(with_({ globalPassThroughEnv: ["CHROME", "!CHROME"] })).toBe(false);
      expect(with_({ globalPassThroughEnv: ["CHROME_*"] })).toBe(false);
      expect(with_({ globalPassThroughEnv: ["QUINT_HOME"] })).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
