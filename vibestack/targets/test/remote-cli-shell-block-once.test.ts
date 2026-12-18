import { describe, expect, it } from "vitest";
import { withShellBlock } from "../../remote/cli.ts";

describe("shell block setup", () => {
  it("leaves one shell block when setup runs again", () => {
    const stale = "# >>> vibestack remote >>>\n__vs_bin=/old/bin\n# <<< vibestack remote <<<\n";
    const once = withShellBlock(`export EDITOR=vi\n${stale}alias ll='ls -l'\n${stale}`, "/new/bin");
    expect(once.match(/# >>> vibestack remote >>>/g)).toHaveLength(1);
    expect(once).toContain("__vs_bin=/new/bin");
    expect(once).not.toContain("/old/bin");
    expect(once).toContain("export EDITOR=vi\n");
    expect(once).toContain("alias ll='ls -l'\n");
    expect(withShellBlock(once, "/new/bin")).toBe(once);
  });
});
