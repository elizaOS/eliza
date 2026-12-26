import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { auditExternalServices } from "../registry.ts";

test("hosts under a two-part public suffix name their registrable label", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-host-suffix-"));
  try {
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "src", "clients.ts"),
      [
        'export const a = "https://api.acme.co.uk/v1";',
        'export const b = "https://api.globex.com.au/v1";',
        'export const c = "https://api.initech.org.uk/v1";',
        'export const d = "https://api.umbrella.com/v1";',
      ].join("\n"),
    );
    const audit = auditExternalServices(root);
    expect(audit.services.map((s) => s.service).sort()).toEqual([
      "acme",
      "globex",
      "initech",
      "umbrella",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
