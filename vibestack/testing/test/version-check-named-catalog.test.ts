import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectProjectVibestack } from "../../version-check.ts";

function project(specifier: string, workspace: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vs-catalog-"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "demo", devDependencies: { vibestack: specifier } }));
  fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), workspace);
  return root;
}

describe("version-check pnpm catalogs", () => {
  it("resolves a named catalog specifier from catalogs", () => {
    const root = project("catalog:tools", "catalogs:\n  tools:\n    vibestack: 0.3.5\n  other:\n    vibestack: 0.2.0\n");
    expect(detectProjectVibestack(root).specifier).toBe("0.3.5");
  });

  it("resolves the default catalog from catalogs.default", () => {
    const root = project("catalog:", "catalogs:\n  default:\n    vibestack: 0.3.6\n");
    expect(detectProjectVibestack(root).specifier).toBe("0.3.6");
  });
});
