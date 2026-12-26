import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { recordPageFiles } from "../../studio/pack-page.ts";

test("a public symlink cycle or broken link does not stop recording page files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-pack-"));
  const pub = path.join(root, "public");
  fs.mkdirSync(pub);
  fs.writeFileSync(path.join(pub, "robots.txt"), "x");
  fs.symlinkSync(pub, path.join(pub, "loop"));
  fs.symlinkSync(path.join(pub, "missing"), path.join(pub, "broken"));
  const page = path.join(root, "page");
  recordPageFiles(page, ["index.html"], pub);
  expect(JSON.parse(fs.readFileSync(page + ".files.json", "utf8"))).toEqual(["index.html", "robots.txt"]);
});
