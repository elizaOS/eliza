import { describe, expect, it } from "vitest";
import { versionedReleaseTarballUrl } from "../../upgrade.ts";

describe("versionedReleaseTarballUrl", () => {
  it("builds the pinned release tarball URL", () => {
    const url = "https://github.com/lalalune/vibestack/releases/download/v1.2.3/vibestack-1.2.3.tgz";
    expect(versionedReleaseTarballUrl("vibestack", "1.2.3")).toBe(url);
    expect(versionedReleaseTarballUrl("vibestack", "v1.2.3")).toBe(url);
    expect(versionedReleaseTarballUrl("vibestack", "v1.2.3-beta.1")).toContain("/v1.2.3-beta.1/vibestack-1.2.3-beta.1.tgz");
  });
  it("trims padding and repeated v prefixes instead of putting them in the URL", () => {
    expect(versionedReleaseTarballUrl("vibestack", " vv1.2.3 ")).toBe(
      "https://github.com/lalalune/vibestack/releases/download/v1.2.3/vibestack-1.2.3.tgz",
    );
  });
});
