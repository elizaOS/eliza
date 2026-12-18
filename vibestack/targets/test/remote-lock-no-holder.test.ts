import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withLockBy } from "../../remote/lock.ts";

describe("directory lock", () => {
  it("refuses a lock directory that names no holder instead of waiting on it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-lock-"));
    try {
      const lock = path.join(dir, "held.lock");
      fs.mkdirSync(lock);
      await expect(withLockBy(lock, Date.now() + 5_000, () => "ran", "missed")).rejects.toThrow("is not a lock: it names no holder");
      expect(fs.existsSync(lock)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
