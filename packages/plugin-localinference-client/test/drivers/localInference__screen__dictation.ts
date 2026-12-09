// spec/localInference/screen/dictation.md, "Story: Dictate instead of typing"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/localInference__screen__dictation.conformance.ts";
import type { Recorder } from "../../gen/localInference__screen__dictation.ts";
import { VoiceRecorder } from "../../src/screen/index.vibe";
import { screenMachineDriver } from "./_screen-harness.ts";

export const driver: Driver<Recorder> = screenMachineDriver(() =>
  Effect.gen(function* () { return yield* VoiceRecorder.Machine; }).pipe(Effect.provide(VoiceRecorder.machine())),
);

export const options: Options<Recorder> = { keys: ["dictation-a"] };
