import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { auditExternalServices } from "../registry.ts";

test("audit uses the default profile foundry src, not another section's", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-foundry-section-"));
  try {
    fs.mkdirSync(path.join(root, "contracts"), { recursive: true });
    fs.mkdirSync(path.join(root, "ci-contracts"), { recursive: true });
    fs.writeFileSync(path.join(root, "foundry.toml"), '[profile.ci]\nsrc = "ci-contracts"\n[profile.default]\nsrc = "contracts"\n');
    fs.writeFileSync(path.join(root, "contracts", "Vault.sol"), 'string constant U = "https://acme.com/v1";');
    fs.writeFileSync(path.join(root, "ci-contracts", "Vault.sol"), 'string constant U = "https://globex.com/v1";');
    const audit = auditExternalServices(root);
    expect(audit.services.map((s) => s.service)).toEqual(["acme"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
