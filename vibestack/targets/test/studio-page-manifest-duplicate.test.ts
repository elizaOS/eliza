import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { verifyPageFiles } from "../../studio/pack-page.ts";

describe("studio page manifest", () => {
  it("refuses a manifest that lists one file twice", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-page-"));
    try {
      const page = path.join(dir, "page");
      fs.mkdirSync(page);
      fs.writeFileSync(path.join(page, "index.html"), "<html></html>");
      fs.writeFileSync(path.join(page, "app.js"), "");
      fs.writeFileSync(`${page}.files.json`, JSON.stringify(["index.html", "index.html"]));
      expect(() => verifyPageFiles(page)).toThrow("Invalid Studio page build manifest");
      fs.writeFileSync(`${page}.files.json`, JSON.stringify(["app.js", "index.html"]));
      expect(verifyPageFiles(page)).toEqual(["app.js", "index.html"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
