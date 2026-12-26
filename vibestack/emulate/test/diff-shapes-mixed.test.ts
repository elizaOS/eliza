import { describe, expect, it } from "vitest";
import { diffShapes, extractShape } from "../verify.ts";

describe("diffShapes mixed envelope and raw payload", () => {
  it("compares the envelope body shape against a raw payload", () => {
    const expected = { status: 200, contentType: "application/json", body: extractShape({ ok: true }) };
    expect(diffShapes(expected, { ok: true })).toEqual({ ok: true, issues: [] });
    expect(diffShapes({ ok: true }, expected).ok).toBe(true);
    expect(diffShapes(expected, { ok: "yes" }).ok).toBe(false);
  });
});
