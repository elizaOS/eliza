import { describe, expect, it } from "vitest";
import { getFileExtension } from "../src/media/mime.vibe";

describe("getFileExtension query/fragment slash hardening", () => {
  it("does not extract extensions from slashes inside query strings or fragments", () => {
    expect(getFileExtension("/uploads/photo.png?redirect=https://evil.com/a/b.exe")).toBe(".png");
    expect(getFileExtension("/api/download/report.pdf?next=/home/index.html")).toBe(".pdf");
    expect(getFileExtension("file:///tmp/photo.png?ref=/other/file.txt")).toBe(".png");
    expect(getFileExtension("/api/download?next=/evil/payload.exe")).toBeUndefined();
    expect(getFileExtension("/api/download?next=payload.exe")).toBeUndefined();
    expect(getFileExtension("/uploads/photo?x=.exe")).toBeUndefined();
    expect(getFileExtension("  https://example.com/a/photo.webp?next=/x/y.exe  ")).toBe(".webp");
  });

  it("preserves literal POSIX filenames containing ? or # without path slashes", () => {
    expect(getFileExtension("/uploads/report?draft.pdf")).toBe(".pdf");
    expect(getFileExtension("/uploads/photo#1.png")).toBe(".png");
  });
});
