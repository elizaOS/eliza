import { spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"

test("a design command argument it does not know is refused", () => {
  const cli = new URL("../cli.ts", import.meta.url).pathname
  const cwd = mkdtempSync(join(tmpdir(), "design-cli-"))
  for (const args of [["build", "extra"], ["check", "--write"], ["apply", "changes.json", "--write", "--dry-run"], ["apply", "changes.json", "other.json"]]) {
    const run = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" })
    expect(run.status).toBe(1)
    expect(run.stderr).toContain("usage: cli.ts build | check | apply <changes.json> [--write]")
  }
})
