import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("whitespace in --manifest", () => {
  it("refuses a whitespace-only --manifest as a usage error", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-blank-"));
    try {
      const stderr: string[] = [];
      expect(
        await runEmulateCommand(["status", "--manifest", "   "], root, {
          stdout: () => {},
          stderr: (line: string) => stderr.push(line),
        }),
      ).toBe(2);
      expect(stderr.join("\n")).toContain("--manifest must be a non-empty string");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("trims a padded --manifest instead of reading an empty manifest", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-padded-"));
    try {
      fs.writeFileSync(
        path.join(root, "custom.json"),
        JSON.stringify({
          version: 1,
          entries: [
            {
              service: "stripe",
              kind: "http",
              provider: "vibestack-custom",
              baseUrlEnv: "STRIPE_BASE_URL",
              files: [],
              status: "unverified",
              contractHash: "",
            },
          ],
        }),
      );
      const stdout: string[] = [];
      expect(
        await runEmulateCommand(["status", "--manifest", " custom.json "], root, {
          stdout: (line: string) => stdout.push(line),
          stderr: () => {},
        }),
      ).toBe(0);
      expect(stdout.join("\n")).toContain("stripe");
      expect(stdout.join("\n")).toContain("1 unverified");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
