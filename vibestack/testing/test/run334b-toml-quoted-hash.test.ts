import { describe, expect, it } from "vitest";
import { parseTomlStringArray } from "../../util.ts";

describe("parseTomlStringArray quoted hash", () => {
  it("keeps entries whose quoted name holds a #", () => {
    const content = "[workspace]\nmembers = [\"crates/foo#bar\", \"crates/baz\"] # members\n";
    expect(parseTomlStringArray(content, /^\[workspace\]$/, "members")).toEqual(["crates/foo#bar", "crates/baz"]);
  });
});
