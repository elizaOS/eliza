import { describe, expect, it } from "vitest";
import { syncDoc } from "../../design/generate.ts";
import type { Tokens } from "../../design/tokens.ts";

describe("token table sync", () => {
  it("syncs past a stray end marker before the table", () => {
    const tokens = { color: { light: {}, dark: {} }, motion: { duration: {}, ease: {} } } as unknown as Tokens;
    const doc = "<!-- tokens:end -->\n<!-- tokens:start -->\nstale\n<!-- tokens:end -->\n";
    const synced = syncDoc(doc, tokens);
    expect(synced.startsWith("<!-- tokens:end -->\n<!-- tokens:start -->\n")).toBe(true);
    expect(synced).not.toContain("stale");
    expect(() => syncDoc("<!-- tokens:start -->\n", tokens)).toThrow("design.md needs");
  });
});
