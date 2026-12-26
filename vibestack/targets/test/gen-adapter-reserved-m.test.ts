import { describe, expect, it } from "vitest";
import { effectAdapter } from "../../gen/vibe.ts";

const generated = (extra: string) => [
  `export interface Meta { tag: string }`,
  extra,
].join("\n");

describe("effect adapter reserved names", () => {
  it("refuses a definition named like the adapter's own module alias", () => {
    expect(() => effectAdapter("ledger", "spec/ledger.md", generated(`export const M: Meta = { tag: "init" };`), "pkg"))
      .toThrow("`M` is a name of the generated Effect adapter");
  });
  it("still writes the adapter for an ordinary definition", () => {
    expect(effectAdapter("ledger", "spec/ledger.md", generated(`export const defaultMeta: Meta = { tag: "init" };`), "pkg"))
      .toContain("export { defaultMeta }");
  });
});
