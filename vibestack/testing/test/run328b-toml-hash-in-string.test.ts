import { describe, expect, it } from "vitest";
import { parseTomlStringArray } from "../../util.ts";

describe("parseTomlStringArray", () => {
  it("reads a member whose name holds a hash", () => {
    const cargo = '[workspace]\nmembers = ["crates/a#b", "crates/c"] # the members\n';
    expect(parseTomlStringArray(cargo, /^\[workspace\]$/i, "members")).toEqual(["crates/a#b", "crates/c"]);
  });
});
