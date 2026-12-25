import { describe, expect, it } from "vitest";
import { syncDoc } from "../../design/generate.ts";
import type { Tokens } from "../../design/tokens.ts";

describe("syncDoc table cells", () => {
  it("keeps a value holding a line separator on its table row", () => {
    const tokens = {
      color: { light: { background: "oklch(1 0 0)" }, dark: {} },
      motion: { duration: {}, ease: {} },
      font: { sans: "A\u2028B", mono: "x" },
    } as unknown as Tokens;
    const doc = syncDoc("<!-- tokens:start -->\n<!-- tokens:end -->\n", tokens);
    expect(doc).not.toContain("\u2028");
    expect(doc).toContain("A B");
  });
});
