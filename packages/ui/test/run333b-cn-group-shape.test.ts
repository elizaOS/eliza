import { describe, expect, it } from "vitest";
import { cnFor } from "../src/lib/cn.ts";

describe("cnFor token group shape", () => {
  it("invents no numeric theme names from a string group", () => {
    expect(cnFor({ text: "abc" })("text-0", "text-1")).toBe("text-0 text-1");
  });
});
