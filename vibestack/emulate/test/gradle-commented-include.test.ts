import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { auditExternalServices } from "../registry.ts";

test("a commented-out gradle include declares no module to scan", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-gradle-comment-"));
  try {
    fs.writeFileSync(
      path.join(root, "settings.gradle.kts"),
      ['// include(":legacy")', '/* include(":blocked") */', 'include(":app")'].join("\n"),
    );
    for (const [mod, host] of [["legacy", "legacyhost"], ["blocked", "blockedhost"], ["app", "apphost"]] as const) {
      fs.mkdirSync(path.join(root, mod, "src", "main"), { recursive: true });
      fs.writeFileSync(
        path.join(root, mod, "src", "main", "Client.kt"),
        `val url = "https://api.${host}.com/v1"\n`,
      );
    }
    const audit = auditExternalServices(root);
    expect(audit.services.map((s) => s.service)).toEqual(["apphost"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
