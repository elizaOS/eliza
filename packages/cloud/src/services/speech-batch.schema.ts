// spec/cloud/services/speech.md, "Story: Speak a reply as audio"
import { Schema } from "effect";

const spoken = (minimum: number) => Schema.String.check(Schema.isMinLength(minimum), Schema.isMaxLength(5000));

export const SynthesisBody = Schema.Struct({
  text: spoken(1),
  previousText: Schema.optionalKey(spoken(0)),
  nextText: Schema.optionalKey(spoken(0)),
  voiceId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/[^\s\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufffc]/))),
  modelId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/[^\s\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufffc]/))),
  format: Schema.optionalKey(Schema.Literals(["mp3", "wav"])),
  speed: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0.7, maximum: 1.2 }))),
  applyTextNormalization: Schema.optionalKey(Schema.Literals(["auto", "off"])),
  withTimestamps: Schema.optionalKey(Schema.Boolean),
});
export type SynthesisBody = typeof SynthesisBody.Type;
