import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { copyLocalImports } from "../../compare.ts";

test("copyLocalImports copies imports the spec parser reads past spacing and comments", () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "vibestack-copy-imports-"));
  const src = path.join(root, "src");
  const dest = path.join(root, "dest");
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(src, "a.md"), "# a\n");
  fs.writeFileSync(path.join(src, "b.md"), "# b\n");
  copyLocalImports('import a . * from "./a"\nimport b /* note */ from "./b"\n', src, dest);
  expect(fs.existsSync(path.join(dest, "a.md"))).toBe(true);
  expect(fs.existsSync(path.join(dest, "b.md"))).toBe(true);
});
