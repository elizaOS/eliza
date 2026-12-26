import { describe, expect, it } from "vitest";
import { attachQaProbes, type QaPageLike } from "../evidence.ts";

describe("attachQaProbes minErrorStatus", () => {
  it("refuses a threshold that is not an HTTP status code, before attaching", () => {
    let attached = 0;
    const page: QaPageLike = { on: () => { attached += 1; } };
    for (const minErrorStatus of [Number.NaN, 0, 99, 400.5, 600, Number.POSITIVE_INFINITY])
      expect(() => attachQaProbes(page, { minErrorStatus })).toThrow("minErrorStatus must be an HTTP status code");
    expect(attached).toBe(0);
    expect(() => attachQaProbes(page, { minErrorStatus: 400 })).not.toThrow();
    expect(attached).toBe(3);
  });
});
