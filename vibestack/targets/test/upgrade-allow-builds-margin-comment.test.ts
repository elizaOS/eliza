import { describe, expect, it } from "vitest";
import { builtDependencyLists } from "../../upgrade.ts";

describe("builtDependencyLists", () => {
  it("keeps entries after a comment at the margin", () => {
    const out = builtDependencyLists("allowBuilds:\n  esbuild: true\n# native binaries\n  sharp: false\ncatalog:\n  react: 19.0.0\n");
    expect(out).toContain("onlyBuiltDependencies:\n  - esbuild");
    expect(out).toContain("ignoredBuiltDependencies:\n  - sharp");
    expect(out).toContain("catalog:\n  react: 19.0.0");
    expect(out).not.toContain("allowBuilds");
  });
  it("leaves a comment before the next key with that key", () => {
    const out = builtDependencyLists("allowBuilds:\n  esbuild: true\n# about the catalog\ncatalog:\n  react: 19.0.0\n");
    expect(out).toContain("# about the catalog\ncatalog:");
  });
});
