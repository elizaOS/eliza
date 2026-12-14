import { describe, expect, it } from "vitest";
import { buildSwiftTestFilter } from "../../qa/runners.ts";

describe("buildSwiftTestFilter regex characters", () => {
  it("escapes metacharacters in a filter name", () => {
    const filter = buildSwiftTestFilter(["Foo.test+case", "Bar"])!;
    expect(new RegExp(filter).test("Foo/test+case")).toBe(true);
    expect(new RegExp(filter).test("Foo/testcase")).toBe(false);
    expect(new RegExp(filter).test("Bar")).toBe(true);
    const single = buildSwiftTestFilter(["Foo.test+case"])!;
    expect(new RegExp(single).test("Foo/test+case")).toBe(true);
    expect(new RegExp(single).test("FooXtestcase")).toBe(false);
  });
});
