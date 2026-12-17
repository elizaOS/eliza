import { describe, expect, it } from "vitest";
import { inside } from "../../remote/adopt.ts";

describe("inside", () => {
  it("counts a child named like a parent reference as inside", () => {
    expect(inside("/work", "/work/..foo")).toBe(true);
    expect(inside("/work", "/work/..foo/kept")).toBe(true);
    expect(inside("/work", "/work")).toBe(true);
    expect(inside("/work", "/other")).toBe(false);
    expect(inside("/work", "/work/../other")).toBe(false);
  });
});
