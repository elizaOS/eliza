import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { detectProjectVibestack } from "../../version-check.ts";

test("a named pnpm catalog specifier resolves through catalogs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-catalog-"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ devDependencies: { vibestack: "catalog:tools" } }));
  fs.writeFileSync(
    path.join(root, "pnpm-workspace.yaml"),
    "catalog:\n  vibestack: 0.1.0\ncatalogs:\n  other:\n    vibestack: 0.2.0\n  tools:\n    vibestack: 0.3.5\n",
  );
  expect(detectProjectVibestack(root).specifier).toBe("0.3.5");
});
