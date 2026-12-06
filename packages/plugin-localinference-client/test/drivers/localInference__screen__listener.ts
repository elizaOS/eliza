// spec/localInference/screen/listener.md, "Story: See and control the listener"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/localInference__screen__listener.conformance.ts";
import type { Event, Listener } from "../../gen/localInference__screen__listener.ts";
import { VoiceListener } from "../../src/screen/index.vibe";

type MachineShape = VoiceListener.Machine["Service"];

const entities = new Map<string, MachineShape>();

function entityOf(key: string): MachineShape {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const made = Effect.runSync(
    Effect.gen(function* () {
      return yield* VoiceListener.Machine;
    }).pipe(Effect.provide(VoiceListener.machine())),
  );
  entities.set(key, made);
  return made;
}

export const driver: Driver<Listener> = {
  reset: () => { entities.clear(); },
  dispatch: (key, event: Event) => Effect.runSync(
    entityOf(key).send(event).pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))),
  ),
  observe: (key) => Effect.runSync(entityOf(key).get()),
};

export const options: Options<Listener> = {
  keys: ["listener-a"],
};
