// spec/localInference/screen/index.md, "Story: Hold a spoken conversation"; spec/localInference/screen/index.md, "Story: Mute, interrupt and stop"; spec/localInference/screen/index.md, "Story: Pause for a phone call"; spec/localInference/screen/index.md, "Story: Keep talking when speech fails"; spec/localInference/screen/index.md, "Story: Go where the conversation takes me"; spec/localInference/screen/index.md, "Story: Choose where my speech goes"; spec/localInference/screen/index.md, "Story: Dictate into a field"
import { Effect, Layer } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver, Options } from "../../gen/localInference__screen.conformance.ts";
import type { Event, Voice } from "../../gen/localInference__screen.ts";
import { VoiceScreen, storedVoice } from "../../src/screen/index.vibe";

type MachineShape = VoiceScreen.Machine["Service"];

const entities = new Map<string, MachineShape>();

function entityOf(key: string): MachineShape {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const made = Effect.runSync(
    Effect.gen(function* () {
      return yield* VoiceScreen.Machine;
    }).pipe(Effect.provide(Layer.provide(storedVoice(`voice-${key}`), KeyValueStore.layerMemory))),
  );
  entities.set(key, made);
  return made;
}

export const driver: Driver<Voice> = {
  reset: () => { entities.clear(); },
  dispatch: (key, event: Event) => Effect.runSync(
    entityOf(key).send(event).pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))),
  ),
  observe: (key) => Effect.runSync(entityOf(key).get()),
};

export const options: Options<Voice> = {
  keys: ["screen-a"],
};
