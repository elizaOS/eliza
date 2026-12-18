import { describe, expect, it } from "vitest";
import { parseTomlStringArray } from "../../util.ts";
describe("parseTomlStringArray", () => {
  it("keeps a # that is inside a quoted member", () => {
    const toml = '[workspace]\nmembers = ["crates/#core", "crates/app"] # the workspace\n';
    expect(parseTomlStringArray(toml, /^\[workspace\]$/i, "members")).toEqual(["crates/#core", "crates/app"]);
  });
  it("still drops a real comment and reads a plain array", () => {
    const toml = "[workspace]\nmembers = [\n  'crates/a', # first\n  \"crates/b\",\n]\n";
    expect(parseTomlStringArray(toml, /^\[workspace\]$/i, "members")).toEqual(["crates/a", "crates/b"]);
  });
});
