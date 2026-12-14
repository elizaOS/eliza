import { describe, expect, it } from "vitest";
import { parseJunitXml } from "../junit.ts";

describe("parseJunitXml", () => {
  it("drops a numeric entity that names no character", () => {
    const xml = '<testsuite><testcase classname="C" name="a &#x110000; b &#xD800; c &#65;"/></testsuite>';
    expect(parseJunitXml(xml).map((c) => c.name)).toEqual(["a  b  c A"]);
  });
});
