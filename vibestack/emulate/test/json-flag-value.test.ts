import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("--json as a flag value", () => {
  it("does not switch usage errors to JSON output", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "json-flag-value-"));
    try {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const io = {
        stdout: (line: string) => stdout.push(line),
        stderr: (line: string) => stderr.push(line),
      };
      expect(
        await runEmulateCommand(["capture", "--body", "--json", "--bogus"], root, io),
      ).toBe(2);
      expect(stdout).toEqual([]);
      expect(stderr.join("\n")).toContain("unknown option: --bogus");

      expect(await runEmulateCommand(["capture", "--", "--json"], root, io)).toBe(1);
      expect(stdout).toEqual([]);
      expect(stderr.join("\n")).toContain("capture requires --service");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
