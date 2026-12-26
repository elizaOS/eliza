import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { ownerConfigFor } from "../../config.ts";

test("an owner prefix spelled with empty or dot segments finds its owner", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-owner-"));
  try {
    fs.mkdirSync(path.join(root, "packages", "app"), { recursive: true });
    fs.writeFileSync(path.join(root, "vibestack.json"), JSON.stringify({
      spec: { owners: { app: { dir: "packages/app", lang: "python" } } },
    }));
    for (const prefix of ["packages/app", "packages//app", "packages/./app", "./packages/app/", "packages/app/."]) {
      const owner = ownerConfigFor(root, prefix);
      expect(owner.dir).toBe("packages/app");
      expect(owner.lang).toBe("python");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
