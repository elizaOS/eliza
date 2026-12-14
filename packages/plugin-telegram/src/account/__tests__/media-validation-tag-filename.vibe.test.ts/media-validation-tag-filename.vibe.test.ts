import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sanitizeUploadFileName } from "../media-validation.vibe";

describe("sanitizeUploadFileName tag characters", () => {
  it("refuses tag characters hidden in an upload filename", () => {
    // U+E0001 LANGUAGE TAG and the U+E0020-U+E007F tag characters are
    // invisible, so a name carrying them displays as a different name
    // than the one that was validated.
    for (const tag of ["\u{E0001}", "\u{E0020}", "\u{E0061}", "\u{E007F}"]) {
      assert.equal(sanitizeUploadFileName(`report${tag}.txt`), undefined);
    }
  });

  it("still allows an ordinary filename", () => {
    assert.equal(sanitizeUploadFileName("report.txt"), "report.txt");
  });
});
