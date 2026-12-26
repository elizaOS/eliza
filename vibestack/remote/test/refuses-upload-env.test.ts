import { describe, expect, it } from "vitest";
import { refusesUpload } from "../client.ts";

describe("refusesUpload", () => {
  it("honours the upload opt-in however the user capitalised or padded it", () => {
    const past = 51 * 1024 * 1024;
    expect(refusesUpload(past, {})).toBe(true);
    expect(refusesUpload(past, { VSR_UPLOAD_HISTORY: "1" })).toBe(false);
    expect(refusesUpload(past, { VSR_UPLOAD_HISTORY: "TRUE" })).toBe(false);
    expect(refusesUpload(past, { VSR_UPLOAD_HISTORY: " Yes " })).toBe(false);
    expect(refusesUpload(past, { VSR_UPLOAD_HISTORY: "no" })).toBe(true);
    expect(refusesUpload(1024, {})).toBe(false);
  });
});
