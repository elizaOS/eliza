import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sanitizeUploadFileName } from "../media-validation.vibe";

describe("sanitizeUploadFileName interlinear annotation", () => {
  it("refuses interlinear annotation anchors in an upload filename", () => {
    // U+FFF9-U+FFFB are invisible format characters, so a name carrying
    // them displays as a different name than the one that was validated.
    for (const anchor of ["\uFFF9", "\uFFFA", "\uFFFB"]) {
      assert.equal(sanitizeUploadFileName(`report${anchor}.txt`), undefined);
    }
  });

  it("still allows an ordinary filename", () => {
    assert.equal(sanitizeUploadFileName("report.txt"), "report.txt");
  });
});
