import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { inheritedPytestFiles } from "../stamps.ts";

test("an owner outside the project inherits no pytest files from its ancestors", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "inherited-pytest-"));
  const project = path.join(base, "project");
  const owner = path.join(base, "elsewhere", "owner");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(owner, { recursive: true });
  fs.writeFileSync(path.join(base, "conftest.py"), "");
  fs.writeFileSync(path.join(base, "elsewhere", "conftest.py"), "");
  expect(inheritedPytestFiles(project, owner)).toEqual([]);
  // Inside the project the walk still reaches the project root.
  const inner = path.join(project, "a", "b");
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(project, "conftest.py"), "");
  expect(inheritedPytestFiles(project, inner)).toContain(path.join(project, "conftest.py"));
});
