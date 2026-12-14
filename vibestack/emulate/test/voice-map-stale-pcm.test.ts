import { describe, expect, it } from "vitest";
import { createVoiceTranscriptMap } from "../fixtures.ts";

describe("voice transcript map", () => {
  it("forgets the old PCM when a transcript is re-registered", () => {
    const map = createVoiceTranscriptMap();
    const first = map.register("hello");
    const second = map.register("hello", { durationMs: 400 });
    expect(map.transcribe(first.pcm)).toBeUndefined();
    expect(map.transcribe(second.pcm)).toBe("hello");
  });
});
