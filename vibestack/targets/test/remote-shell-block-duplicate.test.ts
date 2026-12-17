import { describe, expect, it } from "vitest";
import { withShellBlock } from "../../remote/cli.ts";

describe("withShellBlock", () => {
  it("leaves no second stale shim block in a shell file", () => {
    const stale = withShellBlock("export KEEP=1\n", "/old/bin");
    const doubled = `${stale}${withShellBlock("", "/older/bin")}export AFTER=1\n`;
    const once = withShellBlock(doubled, "/new/bin");
    expect(once.split("vibestack remote >>>").length).toBe(2);
    expect(once).toContain("/new/bin");
    expect(once).not.toContain("/old/bin");
    expect(once).not.toContain("/older/bin");
    expect(once.startsWith("export KEEP=1\n")).toBe(true);
    expect(once.endsWith("export AFTER=1\n")).toBe(true);
    expect(withShellBlock(once, "/new/bin")).toBe(once);
  });
});
