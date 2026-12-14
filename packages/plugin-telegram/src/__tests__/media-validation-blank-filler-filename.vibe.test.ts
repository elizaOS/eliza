import { describe, expect, it } from "vitest";
import { sanitizeUploadFileName } from "../account/media-validation.vibe";

describe("sanitizeUploadFileName blank fillers", () => {
  it("refuses Hangul fillers and Braille blank in an upload filename", () => {
    expect(sanitizeUploadFileName("photo\u115f.jpg")).toBeUndefined();
    expect(sanitizeUploadFileName("photo\u1160.jpg")).toBeUndefined();
    expect(sanitizeUploadFileName("photo\u2800.jpg")).toBeUndefined();
    expect(sanitizeUploadFileName("photo\u3164.jpg")).toBeUndefined();
    expect(sanitizeUploadFileName("photo\uffa0.jpg")).toBeUndefined();
  });
});
