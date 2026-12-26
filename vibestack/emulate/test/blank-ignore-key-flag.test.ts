import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("blank --ignore-key", () => {
  it.each(["", "   "])("refuses a blank verify ignore key %j", async (blank) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "blank-ignore-key-"));
    const stderr: string[] = [];
    try {
      fs.writeFileSync(path.join(root, "cap.json"), "{}");
      const code = await runEmulateCommand(
        ["verify", "--service", "stripe", "--capture", "cap.json",
         "--emulator-url", "http://127.0.0.1:9", "--ignore-key", blank],
        root,
        { stdout: () => {}, stderr: (l: string) => stderr.push(l) },
      );
      expect(code).toBe(2);
      expect(stderr.join("\n")).toContain("--ignore-key must not be blank");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
