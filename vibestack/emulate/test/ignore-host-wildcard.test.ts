import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { auditExternalServices } from "../registry.ts";

test("a wildcard ignoreHosts pattern covers subdomains, not the bare domain", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-ignore-wildcard-"));
  try {
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "src", "clients.ts"),
      [
        'export const bare = "https://acme.com/v1";',
        'export const sub = "https://api.acme.com/v1";',
        'export const other = "https://globex.com/v1";',
      ].join("\n"),
    );
    const audit = auditExternalServices(root, { ignoreHosts: ["*.acme.com"] });
    expect(audit.services.map((s) => s.service).sort()).toEqual(["acme", "globex"]);
    const exact = auditExternalServices(root, { ignoreHosts: ["acme.com"] });
    expect(exact.services.map((s) => s.service)).toEqual(["globex"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
