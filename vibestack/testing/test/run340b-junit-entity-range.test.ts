import { expect, test } from "vitest";
import { parseJunitXml } from "../junit.ts";

test("a report with an entity past the last code point still reads", () => {
  const xml = '<testsuite><testcase classname="A" name="b"><failure message="boom &#x110000; &#65;"/></testcase></testsuite>';
  expect(parseJunitXml(xml)[0]?.failureMessages[0]).toContain("boom");
  expect(parseJunitXml(xml)[0]?.failureMessages[0]).toContain("A");
});
