import { describe, expect, it } from "vitest";
import { createVoiceTranscriptMap } from "../fixtures.ts";

describe("VoiceTranscriptMap re-register", () => {
  it("forgets the hashes of the entry it replaces", () => {
    const map = createVoiceTranscriptMap();
    const first = map.register("hello", { frequencyHz: 300 });
    const second = map.register("hello", { frequencyHz: 500 });
    expect(map.entries()).toHaveLength(1);
    expect(map.transcribe(first.pcm)).toBeUndefined();
    expect(map.transcribe(second.pcm)).toBe("hello");
  });
});
