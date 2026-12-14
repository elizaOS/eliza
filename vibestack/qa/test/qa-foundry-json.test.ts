import { describe, expect, it } from "vitest";
import { parseFoundryTestJson } from "../runners.ts";

describe("parseFoundryTestJson", () => {
  it("reads the json past a brace-led log line", () => {
    const stdout = '{compiling}\n{"test/Foo.t.sol:FooTest":{"test_results":{"testA()":{"status":"Success"}}}}';
    const out = parseFoundryTestJson(stdout);
    expect([...out.keys()]).toEqual(["test/Foo.t.sol"]);
    expect(out.get("test/Foo.t.sol")?.passed).toBe(true);
    const plain = parseFoundryTestJson('{"test/Bar.t.sol:BarTest":{"test_results":{"testB()":{"status":"Success"}}}}');
    expect([...plain.keys()]).toEqual(["test/Bar.t.sol"]);
  });
});
