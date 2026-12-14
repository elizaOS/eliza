import { describe, expect, it } from "vitest";
import { sanitizeUploadFileName } from "../account/media-validation.vibe";

describe("sanitizeUploadFileName Khmer and Mongolian invisibles", () => {
  it("refuses Khmer and Mongolian invisible characters in an upload filename", () => {
    expect(sanitizeUploadFileName("report\u17b4.pdf")).toBeUndefined();
    expect(sanitizeUploadFileName("report\u17b5.pdf")).toBeUndefined();
    expect(sanitizeUploadFileName("report\u180b.pdf")).toBeUndefined();
    expect(sanitizeUploadFileName("report\u180c.pdf")).toBeUndefined();
    expect(sanitizeUploadFileName("report\u180d.pdf")).toBeUndefined();
    expect(sanitizeUploadFileName("report\u180e.pdf")).toBeUndefined();
    expect(sanitizeUploadFileName("report\u180f.pdf")).toBeUndefined();
    expect(sanitizeUploadFileName("report.pdf")).toBe("report.pdf");
  });
});
