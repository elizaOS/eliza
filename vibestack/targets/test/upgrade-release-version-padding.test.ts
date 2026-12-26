import { describe, expect, it } from "vitest";
import { resolveReleaseSpec, versionedReleaseTarballUrl } from "../../upgrade.ts";
describe("versionedReleaseTarballUrl", () => {
  it("reads a padded release version", () => {
    const url = "https://github.com/lalalune/vibestack/releases/download/v1.2.3/vibestack-1.2.3.tgz";
    expect(versionedReleaseTarballUrl("vibestack", "  v1.2.3 ")).toBe(url);
    expect(versionedReleaseTarballUrl("vibestack", " 1.2.3\n")).toBe(url);
  });
  it("still builds the plain url and resolves a padded spec", async () => {
    expect(versionedReleaseTarballUrl("vibestack", "v1.2.3")).toContain("/v1.2.3/vibestack-1.2.3.tgz");
    await expect(resolveReleaseSpec(" v1.2.3 ")).resolves.toContain("/v1.2.3/vibestack-1.2.3.tgz");
  });
});
