import { describe, expect, it } from "vitest";
import { createVoiceTranscriptMap } from "../fixtures.ts";

describe("voice transcript map", () => {
  it("transcribes no shared tone as the last transcript registered", () => {
    const map = createVoiceTranscriptMap();
    const hello = map.register("hello", { frequencyHz: 440 });
    const world = map.register("world", { frequencyHz: 440 });
    expect(world.pcm.equals(hello.pcm)).toBe(true);
    expect(map.transcribe(hello.pcm)).toBeUndefined();
    expect(map.transcribe(hello.wav)).toBe("hello");
    expect(map.transcribe(world.wav)).toBe("world");
    const alone = createVoiceTranscriptMap();
    const solo = alone.register("solo", { frequencyHz: 440 });
    expect(alone.transcribe(solo.pcm)).toBe("solo");
  });
});
