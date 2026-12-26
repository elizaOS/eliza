import { describe, expect, it } from "vitest";
import { isExcludedSpecPath } from "../../config.ts";

const spec = { dir: "spec", exclude: ["drafts"] };

describe("isExcludedSpecPath path spelling", () => {
  it("excludes the plain spellings as before", () => {
    expect(isExcludedSpecPath("spec/drafts/order.md", spec)).toBe(true);
    expect(isExcludedSpecPath("drafts/order.md", spec)).toBe(true);
    expect(isExcludedSpecPath("spec/order.md", spec)).toBe(false);
    expect(isExcludedSpecPath("spec/draftsmen/order.md", spec)).toBe(false);
  });
  it("excludes the same path spelled with repeated separators or dot segments", () => {
    expect(isExcludedSpecPath("./spec//drafts/order.md", spec)).toBe(true);
    expect(isExcludedSpecPath("spec/./drafts/order.md", spec)).toBe(true);
    expect(isExcludedSpecPath("././drafts//order.md", spec)).toBe(true);
    expect(isExcludedSpecPath("spec/drafts/", spec)).toBe(true);
  });
});
