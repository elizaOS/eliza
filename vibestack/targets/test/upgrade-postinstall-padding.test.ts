import { describe, expect, it } from "vitest";
import { updatePostinstall } from "../../upgrade.ts";
describe("updatePostinstall", () => {
  it("does not duplicate or break on a padded or blank postinstall", () => {
    expect(updatePostinstall({ postinstall: "  vibestack link  " })).toEqual({ changed: false, value: "vibestack link" });
    expect(updatePostinstall({ postinstall: "build && vibestack link " })).toEqual({ changed: false, value: "build && vibestack link" });
    expect(updatePostinstall({ postinstall: "   " })).toEqual({ changed: true, value: "vibestack link" });
  });
  it("still appends to an ordinary script and leaves a plain link alone", () => {
    expect(updatePostinstall({ postinstall: "build" })).toEqual({ changed: true, value: "build && vibestack link" });
    expect(updatePostinstall({ postinstall: "vibestack link" })).toEqual({ changed: false, value: "vibestack link" });
    expect(updatePostinstall({})).toEqual({ changed: true, value: "vibestack link" });
  });
});
