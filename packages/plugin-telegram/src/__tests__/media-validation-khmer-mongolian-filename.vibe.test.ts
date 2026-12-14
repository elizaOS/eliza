import { describe, expect, it } from "vitest";
import { safeUploadFileName } from "../account/media-validation";

describe("safeUploadFileName", () => {
  it("refuses Khmer and Mongolian invisible characters", () => {
    expect(safeUploadFileName("report\u17b4.pdf", "application/pdf")).toBeUndefined();
    expect(safeUploadFileName("report\u17b5.pdf", "application/pdf")).toBeUndefined();
    expect(safeUploadFileName("report\u180b.pdf", "application/pdf")).toBeUndefined();
    expect(safeUploadFileName("report\u180c.pdf", "application/pdf")).toBeUndefined();
    expect(safeUploadFileName("report\u180d.pdf", "application/pdf")).toBeUndefined();
    expect(safeUploadFileName("report\u180e.pdf", "application/pdf")).toBeUndefined();
    expect(safeUploadFileName("report\u180f.pdf", "application/pdf")).toBeUndefined();
    expect(safeUploadFileName("report.pdf", "application/pdf")).toBe("report.pdf");
  });
});
