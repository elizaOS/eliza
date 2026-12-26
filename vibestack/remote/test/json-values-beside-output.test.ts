import { describe, expect, it } from "vitest";
import { jsonValues } from "../boat.ts";

describe("jsonValues", () => {
  it("reads a pretty-printed value beside other output", () => {
    expect(jsonValues('note: starting\n{\n  "a": "}",\n  "b": 1\n}\n')).toEqual([{ a: "}", b: 1 }]);
    expect(jsonValues('{\n  "a": 1\n}\n{\n  "b": 2\n}')).toEqual([{ a: 1 }, { b: 2 }]);
    expect(jsonValues('{"a":1}\n{"b":2}')).toEqual([{ a: 1 }, { b: 2 }]);
    expect(jsonValues("no json here")).toEqual([]);
  });
});
