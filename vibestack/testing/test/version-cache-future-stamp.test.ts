import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { readVersionCache } from "../../version-check.ts";

test("a version cache stamped in the future is not fresh forever", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-version-cache-"));
  const file = path.join(dir, "latest-release.json");
  const future = Date.now() + 365 * 24 * 60 * 60 * 1000;
  fs.writeFileSync(file, JSON.stringify({ latest: "1.2.3", checkedAt: future, failedAt: future }));
  expect(readVersionCache(file)).toEqual({ latest: "1.2.3" });
  const past = Date.now() - 1000;
  fs.writeFileSync(file, JSON.stringify({ latest: "1.2.3", checkedAt: past }));
  expect(readVersionCache(file)).toEqual({ latest: "1.2.3", checkedAt: past });
});
