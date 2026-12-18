import { describe, expect, it } from "vitest";
import { isCatalogAllowedVersion } from "../../upgrade.ts";
describe("isCatalogAllowedVersion", () => {
  it("keeps a padded, blank, or catalog spec out of the catalog", () => {
    for (const spec of ["  file:../x", " workspace:*", " https://example.com/x.tgz", "catalog:", " catalog: ", "", "   "])
      expect(isCatalogAllowedVersion(spec)).toBe(false);
  });
  it("still allows an ordinary version and refuses an unpadded local spec", () => {
    expect(isCatalogAllowedVersion("^1.2.3")).toBe(true);
    expect(isCatalogAllowedVersion("latest")).toBe(true);
    expect(isCatalogAllowedVersion("file:../x")).toBe(false);
  });
});
