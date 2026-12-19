import { describe, expect, it } from "vitest";
import { updatePostinstall } from "../../upgrade.ts";
describe("updatePostinstall", () => {
  it("does not append a second link after a semicolon or tight &&", () => {
    expect(updatePostinstall({ postinstall: "build; vibestack link" })).toEqual({ changed: false, value: "build; vibestack link" });
    expect(updatePostinstall({ postinstall: "build&&vibestack link&&echo ok" }).changed).toBe(false);
    expect(updatePostinstall({ postinstall: "vibestack link" }).changed).toBe(false);
  });
  it("still appends or renames when no link step is present", () => {
    expect(updatePostinstall({ postinstall: "build" })).toEqual({ changed: true, value: "build && vibestack link" });
    expect(updatePostinstall({ postinstall: "spec init; build" })).toEqual({ changed: true, value: "vibestack link; build" });
    expect(updatePostinstall({ postinstall: "echo vibestack linker" }).changed).toBe(true);
  });
});
