import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { auditExternalServices } from "../registry.ts";

test("audit scans source files whose extension is not lowercase", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-uppercase-ext-"));
  try {
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "Clients.TS"), 'export const a = "https://acme.com/v1";');
    fs.writeFileSync(path.join(root, "src", "types.D.TS"), 'export const b = "https://globex.com/v1";');
    const audit = auditExternalServices(root);
    expect(audit.services.map((s) => s.service)).toEqual(["acme"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
