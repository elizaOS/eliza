import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("value flags", () => {
  it("does not swallow the next known flag as its value", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flag-swallow-"));
    try {
      const chunks: string[] = [];
      const code = await runEmulateCommand(
        ["capture", "--service", "--json", "--url", "https://api.example.com/customers"],
        root,
        { stdout: (c) => chunks.push(c) },
      );
      expect(code).toBe(2);
      expect(chunks.join("")).toContain("--service requires a value");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
