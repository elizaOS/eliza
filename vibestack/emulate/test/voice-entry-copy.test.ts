import { describe, expect, it } from "vitest";
import { createVoiceTranscriptMap } from "../fixtures.ts";

describe("createVoiceTranscriptMap register", () => {
  it("returns a copy, so mutating it cannot corrupt the stored entry", () => {
    const map = createVoiceTranscriptMap();
    const entry = map.register("hello");
    entry.wav[0] = 0;
    entry.pcm[0] = (entry.pcm[0] ?? 0) ^ 0xff;
    (entry as { transcript: string }).transcript = "mutated";
    const wav = map.synthesize("hello");
    expect(wav[0]).toBe(0x52); // "R" of RIFF
    expect(map.entries()[0]?.transcript).toBe("hello");
    expect(map.transcribe(wav)).toBe("hello");
  });
});
