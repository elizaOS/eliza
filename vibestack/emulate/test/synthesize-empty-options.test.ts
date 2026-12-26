import { expect, test } from "vitest";
import { createVoiceTranscriptMap } from "../fixtures.ts";

test("synthesize with no overrides keeps a custom registration", () => {
  const map = createVoiceTranscriptMap();
  const custom = map.register("hello", { durationMs: 400, frequencyHz: 330 });
  // `{}` / all-undefined options carry no overrides, exactly like omitting
  // the argument: they must not re-register the transcript with defaults.
  expect(map.synthesize("hello", {})).toEqual(custom.wav);
  expect(map.synthesize("hello", { durationMs: undefined })).toEqual(custom.wav);
  expect(map.entries()).toEqual([
    { transcript: "hello", wavHash: custom.wavHash, pcmHash: custom.pcmHash },
  ]);
  expect(map.transcribe(custom.wav)).toBe("hello");
});
