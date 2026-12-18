import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("stories CLI arguments", () => {
  it("refuses an argument it does not know instead of generating", () => {
    const cli = join(import.meta.dirname, "../../stories/cli.ts");
    const cwd = mkdtempSync(join(tmpdir(), "stories-cli-"));
    for (const args of [["gen", "--chec"], ["gen", "extra"]]) {
      let status = 0;
      let stderr = "";
      try {
        execFileSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
      } catch (error) {
        const failed = error as { status?: number; stderr?: string };
        status = failed.status ?? 0;
        stderr = failed.stderr ?? "";
      }
      expect(status).toBe(2);
      expect(stderr).toContain("usage: stories gen [--watch] [--check]");
    }
  });
});
