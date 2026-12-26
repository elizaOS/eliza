import { describe, expect, it } from "vitest";
import { createWavFixture, extractWavTranscriptTag } from "../fixtures.ts";

describe("extractWavTranscriptTag truncated tag", () => {
  it("returns no partial transcript from a truncated ICMT chunk", () => {
    const wav = createWavFixture({ transcriptTag: "hello" });
    expect(extractWavTranscriptTag(wav)).toBe("hello");
    expect(extractWavTranscriptTag(wav.subarray(0, wav.byteLength - 3))).toBeUndefined();
  });
});
