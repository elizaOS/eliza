// spec/localInference/screen/listener.md, "Story: See and control the listener"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/localInference__screen__listener.conformance.ts";
import type { Listener } from "../../gen/localInference__screen__listener.ts";
import { VoiceListener } from "../../src/screen/index.vibe";
import { screenMachineDriver } from "./_screen-harness.ts";

export const driver: Driver<Listener> = screenMachineDriver(() =>
  Effect.gen(function* () { return yield* VoiceListener.Machine; }).pipe(Effect.provide(VoiceListener.machine())),
);

export const options: Options<Listener> = { keys: ["listener-a"] };
