import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { stackProblems } from "../../doctor.ts";

function project(workspace: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-catalog-"));
  fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), workspace);
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { tailwindcss: "catalog:" } }));
  return root;
}

describe("stackProblems quoted catalog key", () => {
  it("reads the plain catalog key as before", () => {
    expect(stackProblems(project("catalog:\n  tailwindcss: ^3.0.0\n"))).toHaveLength(1);
  });
  it("reads a quoted catalog key as the same key", () => {
    expect(stackProblems(project('"catalog":\n  tailwindcss: ^3.0.0\n'))).toHaveLength(1);
    expect(stackProblems(project("'catalog' :\n  tailwindcss: ^4.0.0\n"))).toEqual([]);
  });
});
