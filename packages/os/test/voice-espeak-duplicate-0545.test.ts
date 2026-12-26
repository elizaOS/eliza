import { expect, it } from "vitest";
import { voiceProduct } from "../android/local-inference/scripts/voice-bundle.ts";

it("refuses eSpeak data named twice or not named at all", () => {
  expect(voiceProduct({ espeak: { data: ["en_dict", "lang/gmw/en"] } })).toEqual({
    spanish: false,
    espeakData: ["en_dict", "lang/gmw/en"],
  });
  expect(() => voiceProduct({ espeak: { data: ["en_dict", "en_dict"] } })).toThrow(
    "Selected eSpeak data must name pinned input files",
  );
  expect(() => voiceProduct({ espeak: { data: ["en_dict", " "] } })).toThrow(
    "Selected eSpeak data must name pinned input files",
  );
  expect(() => voiceProduct({ espeak: { data: ["en_dict", 7] } })).toThrow(
    "Selected eSpeak data must name pinned input files",
  );
});
