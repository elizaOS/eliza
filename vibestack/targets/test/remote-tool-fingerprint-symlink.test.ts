import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { toolFingerprint } from "../../remote/prepare.ts";

describe("tool fingerprint symlinked home", () => {
  it("fingerprints a tool home reached by symlink, and what it holds", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vs-tools-"));
    try {
      const cache = path.join(root, "cache");
      const home = path.join(root, "home");
      const shared = path.join(root, "shared", "chromium-1");
      fs.mkdirSync(path.join(shared, "chrome-linux"), { recursive: true });
      fs.mkdirSync(path.join(cache, "ms-playwright"), { recursive: true });
      fs.mkdirSync(path.join(cache, "vibestack", "real-tool"), { recursive: true });
      fs.symlinkSync(shared, path.join(cache, "ms-playwright", "chromium-1"), "dir");
      fs.writeFileSync(path.join(root, "a-file"), "x");
      fs.symlinkSync(path.join(root, "a-file"), path.join(cache, "ms-playwright", "linked-file"));
      const fingerprint = toolFingerprint(cache, home);
      expect(fingerprint).toContain(path.join(cache, "ms-playwright", "chromium-1"));
      expect(fingerprint).toContain(path.join(cache, "ms-playwright", "chromium-1", "chrome-linux"));
      expect(fingerprint).toContain(path.join(cache, "vibestack", "real-tool"));
      expect(fingerprint).not.toContain(path.join(cache, "ms-playwright", "linked-file"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
