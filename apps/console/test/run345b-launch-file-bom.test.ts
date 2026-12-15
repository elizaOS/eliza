import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { launchPlugins } from "../src/dev/launch.vibe";

test("the launch plugins load past a byte order mark", () => {
  const file = join(mkdtempSync(join(tmpdir(), "launch-")), "launch.json");
  writeFileSync(file, "\uFEFF" + JSON.stringify({ policy: { plugins: { load: ["a"], product: "b" } } }));
  expect(launchPlugins(file)).toEqual(["a", "b"]);
});
