import { describe, expect, it } from "vitest";
import { parseJunitXml } from "../../testing/junit.ts";

describe("parseJunitXml CDATA entities", () => {
  it("keeps a CDATA failure message literal", () => {
    const xml = "<testsuite><testcase classname=\"A\" name=\"b\"><failure><![CDATA[expected &lt;tag&gt; &amp; more]]></failure></testcase></testsuite>";
    expect(parseJunitXml(xml)[0]?.failureMessages).toEqual(["expected &lt;tag&gt; &amp; more"]);
  });
});
