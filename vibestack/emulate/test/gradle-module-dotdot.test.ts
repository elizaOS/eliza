import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { auditExternalServices } from "../registry.ts";

describe("auditExternalServices gradle modules", () => {
  it("scans a dotdot-prefixed module but no module that climbs out of the root", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-gradle-"));
    const root = path.join(base, "proj");
    fs.mkdirSync(path.join(root, "..foo", "src", "main"), { recursive: true });
    fs.mkdirSync(path.join(base, "outside", "src", "main"), { recursive: true });
    fs.writeFileSync(path.join(root, "settings.gradle"), 'include("..foo", "a:..:..:outside")\n');
    fs.writeFileSync(path.join(root, "..foo", "src", "main", "a.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(base, "outside", "src", "main", "leak.ts"), "export const y = 2;\n");
    try {
      expect(auditExternalServices(root).scannedFiles).toBe(1);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
