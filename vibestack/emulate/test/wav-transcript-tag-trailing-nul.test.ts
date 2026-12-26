import { describe, expect, it } from "vitest";
import { createWavFixture, extractWavTranscriptTag } from "../fixtures.ts";

describe("extractWavTranscriptTag", () => {
  it("strips only the ICMT terminator, preserving trailing NULs in the tag", () => {
    expect(extractWavTranscriptTag(createWavFixture({ transcriptTag: "hello" }))).toBe("hello");
    expect(extractWavTranscriptTag(createWavFixture({ transcriptTag: "hello\0\0" }))).toBe("hello\0\0");
  });
});
