// spec/localInference/screen/dictation.md, "Story: Dictate instead of typing"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/localInference__screen__dictation.conformance.ts";
import type { Event, Recorder } from "../../gen/localInference__screen__dictation.ts";
import { VoiceRecorder } from "../../src/screen/index.vibe";

type MachineShape = VoiceRecorder.Machine["Service"];

const entities = new Map<string, MachineShape>();

function entityOf(key: string): MachineShape {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const made = Effect.runSync(
    Effect.gen(function* () {
      return yield* VoiceRecorder.Machine;
    }).pipe(Effect.provide(VoiceRecorder.machine())),
  );
  entities.set(key, made);
  return made;
}

export const driver: Driver<Recorder> = {
  reset: () => { entities.clear(); },
  dispatch: (key, event: Event) => Effect.runSync(
    entityOf(key).send(event).pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))),
  ),
  observe: (key) => Effect.runSync(entityOf(key).get()),
};

export const options: Options<Recorder> = {
  keys: ["dictation-a"],
};
