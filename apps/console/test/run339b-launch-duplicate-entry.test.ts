import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { launchPlugins } from "../src/dev/launch.vibe";

test("each launch plugin loads once however often it is listed", () => {
  const file = join(mkdtempSync(join(tmpdir(), "launch-")), "launch.json");
  writeFileSync(file, JSON.stringify({ policy: { plugins: { load: ["a", " a ", "", "b"], product: "a" } } }));
  expect(launchPlugins(file)).toEqual(["a", "b"]);
});
