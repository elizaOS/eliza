import { describe, expect, it } from "vitest";
import { ciNodeVersion } from "../../commands.ts";
import { platformClass } from "../packs.ts";

describe("ciNodeVersion", () => {
  it("names the exact Node, so a CI sync lands in the platform class a box running that Node reads", () => {
    expect(ciNodeVersion()).toBe(process.versions.node);
    expect(platformClass(ciNodeVersion())).toBe(platformClass(process.version));
    expect(platformClass(ciNodeVersion())).not.toBe(platformClass(process.versions.node.split(".")[0]!));
  });
});
