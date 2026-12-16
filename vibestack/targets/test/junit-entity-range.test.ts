import { describe, expect, it } from "vitest";
import { parseJunitXml } from "../../testing/junit.ts";

describe("parseJunitXml numeric entities", () => {
  it("reads no character from an entity outside Unicode", () => {
    const cases = parseJunitXml('<testcase classname="A" name="x&#x110000;y&#55296;z&#65;"/>');
    expect(cases[0]?.name).toBe("xyzA");
  });
});
