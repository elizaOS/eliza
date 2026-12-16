// spec/localInference/screen/output.md, "Story: Listen to a message, a note or a page"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/localInference__screen__output.conformance.ts";
import type { Speaker } from "../../gen/localInference__screen__output.ts";
import { ReadAloud } from "../../src/screen/index.vibe";
import { screenMachineDriver } from "./_screen-harness.ts";

export const driver: Driver<Speaker> = screenMachineDriver(() =>
  Effect.gen(function* () { return yield* ReadAloud.Machine; }).pipe(Effect.provide(ReadAloud.machine())),
);

export const options: Options<Speaker> = { keys: ["output-a"] };
