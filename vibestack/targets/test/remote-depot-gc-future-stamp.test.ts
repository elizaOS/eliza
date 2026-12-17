import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { gcDepot } from "../../remote/depot.ts";

describe("gcDepot future stamp", () => {
  it("runs instead of waiting for a stamp dated ahead of now", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-depot-"));
    const now = Date.parse("2026-12-17T00:00:00Z");
    try {
      const stamp = path.join(root, "gc-at");
      fs.writeFileSync(stamp, "");
      const future = new Date(now + 30 * 24 * 3_600_000);
      fs.utimesSync(stamp, future, future);
      expect(await gcDepot(root, now)).toEqual({ freedBytes: 0, finished: true });
      // The pass that just finished stamps gc-at at the real clock, so an
      // immediate second pass at the same now is still within the day.
      expect(await gcDepot(root, Date.now())).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
