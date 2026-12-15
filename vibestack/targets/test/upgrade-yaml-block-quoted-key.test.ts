import { describe, expect, it } from "vitest";
import { yamlBlockKey } from "../../upgrade.ts";

describe("yamlBlockKey", () => {
  it("reads a quoted top-level key", () => {
    expect(yamlBlockKey('"catalog":')).toBe("catalog");
    expect(yamlBlockKey("'overrides': # pins")).toBe("overrides");
  });
  it("still reads a plain key and refuses a key with a value", () => {
    expect(yamlBlockKey("catalog:")).toBe("catalog");
    expect(yamlBlockKey('"catalog": {}')).toBeUndefined();
    expect(yamlBlockKey("  catalog:")).toBeUndefined();
  });
});
