import { describe, expect, it } from "vitest";
import { sanitizeUploadFileName } from "../account/media-validation.vibe";

describe("sanitizeUploadFileName astral format controls", () => {
  it("refuses Egyptian, shorthand and musical format controls in an upload filename", () => {
    expect(sanitizeUploadFileName("photo\u{13430}.jpg")).toBeUndefined();
    expect(sanitizeUploadFileName("photo\u{1343f}.jpg")).toBeUndefined();
    expect(sanitizeUploadFileName("photo\u{1bca0}.jpg")).toBeUndefined();
    expect(sanitizeUploadFileName("photo\u{1bca3}.jpg")).toBeUndefined();
    expect(sanitizeUploadFileName("photo\u{1d173}.jpg")).toBeUndefined();
    expect(sanitizeUploadFileName("photo\u{1d17a}.jpg")).toBeUndefined();
  });
});
