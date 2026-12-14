import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchPlugins } from "../src/dev/launch.vibe";

it("launchPlugins loads each named plugin once and drops blanks", () => {
  const dir = mkdtempSync(join(tmpdir(), "launch-plugins-"));
  const launch = join(dir, "launch.json");
  writeFileSync(launch, JSON.stringify({ policy: { plugins: { load: ["alpha", "beta", "alpha", "  ", 7], product: "beta" } } }));
  expect(launchPlugins(launch)).toEqual(["alpha", "beta"]);
  writeFileSync(launch, JSON.stringify({ policy: { plugins: { load: [], product: " " } } }));
  expect(launchPlugins(launch)).toEqual([]);
});
