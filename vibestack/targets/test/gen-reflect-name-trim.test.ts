import { describe, expect, it } from "vitest";
import { reflectFile, reflectModule } from "../../gen/kinds.ts";

describe("reflect module name padding", () => {
  it("names the reflect module and file past padding on the spec name", () => {
    expect(reflectModule(" shop ")).toBe("shop_reflect");
    expect(reflectFile(" shop ")).toBe("shop.reflect.qnt");
    expect(reflectModule("shop")).toBe("shop_reflect");
    expect(reflectFile("shop")).toBe("shop.reflect.qnt");
  });
});
