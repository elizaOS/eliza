import { describe, expect, it } from "vitest";
import { normalizeOrigin } from "../../remote/machine.ts";

describe("origin urls", () => {
  it("reads an origin url past its ssh port", () => {
    expect(normalizeOrigin("ssh://git@github.com:2222/ana/shop.git")).toEqual({ key: "github.com/ana/shop", https: "https://github.com/ana/shop" });
    expect(normalizeOrigin("ssh://git@github.com/ana/shop")).toEqual({ key: "github.com/ana/shop", https: "https://github.com/ana/shop" });
    expect(normalizeOrigin("git@github.com:ana/shop.git")).toEqual({ key: "github.com/ana/shop", https: "https://github.com/ana/shop" });
    expect(normalizeOrigin("ssh://git@github.com:ssh/ana/shop")).toBeNull();
  });
});
