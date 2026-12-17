import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { originOf } from "../../remote/machine.ts";

describe("originOf", () => {
  it("reads the last origin url, as git does", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-origin-"));
    try {
      fs.writeFileSync(path.join(dir, "config"), [
        '[remote "origin"]',
        "\turl = https://example.com/first.git",
        '[remote "upstream"]',
        "\turl = https://example.com/upstream.git",
        '[remote "origin"]',
        "\turl = https://example.com/last.git",
        "",
      ].join("\n"));
      expect(originOf(dir)).toBe("https://example.com/last.git");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
