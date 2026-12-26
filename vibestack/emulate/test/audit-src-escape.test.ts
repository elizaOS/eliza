import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { auditExternalServices } from "../registry.ts";

describe("auditExternalServices source discovery", () => {
  it("does not scan a foundry src directory outside the project root", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-audit-"));
    const root = path.join(base, "proj");
    const outside = path.join(base, "outside");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(root, "foundry.toml"), 'src = "../outside"\n');
    fs.writeFileSync(path.join(outside, "leak.ts"), 'export const url = "https://api.example.com";\n');
    try {
      const audit = auditExternalServices(root);
      expect(audit.scannedFiles).toBe(0);
      expect(audit.services).toEqual([]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("still scans a dotdot-prefixed directory inside the root", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-audit-"));
    fs.mkdirSync(path.join(root, "..foo"), { recursive: true });
    fs.writeFileSync(path.join(root, "..foo", "a.ts"), "export const x = 1;\n");
    try {
      const audit = auditExternalServices(root, { scanDirs: ["..foo"] });
      expect(audit.scannedFiles).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
