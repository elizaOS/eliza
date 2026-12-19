import { describe, expect, it } from "vitest";
import { resolveReleaseSpec } from "../../upgrade.ts";

describe("resolveReleaseSpec", () => {
  it("trims padding around a named version instead of returning it as a spec", async () => {
    const url = "https://github.com/lalalune/vibestack/releases/download/v1.2.3/vibestack-1.2.3.tgz";
    await expect(resolveReleaseSpec("1.2.3")).resolves.toBe(url);
    await expect(resolveReleaseSpec(" v1.2.3 ")).resolves.toBe(url);
  });
  it("still passes a non-version spec through, trimmed", async () => {
    await expect(resolveReleaseSpec(" file:../vibestack ")).resolves.toBe("file:../vibestack");
  });
});
