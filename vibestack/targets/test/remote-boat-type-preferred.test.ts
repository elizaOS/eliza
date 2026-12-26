import { describe, expect, it } from "vitest";
import { boatTypesToTry } from "../../remote/boat.ts";

describe("boat types to try", () => {
  it("tries no type larger than the one preferred", () => {
    expect(boatTypesToTry("default", ["xlarge"])).toEqual([]);
    expect(boatTypesToTry("large", ["small", "default", "xlarge"])).toEqual(["default"]);
    expect(boatTypesToTry("xlarge", [])).toEqual(["xlarge", "large", "default"]);
  });
});
