// spec/localInference/screen/output.md, "Story: Listen to a message, a note or a page"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/localInference__screen__output.conformance.ts";
import type { Event, Speaker } from "../../gen/localInference__screen__output.ts";
import { ReadAloud } from "../../src/screen/index.vibe";

type MachineShape = ReadAloud.Machine["Service"];

const entities = new Map<string, MachineShape>();

function entityOf(key: string): MachineShape {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const made = Effect.runSync(
    Effect.gen(function* () {
      return yield* ReadAloud.Machine;
    }).pipe(Effect.provide(ReadAloud.machine())),
  );
  entities.set(key, made);
  return made;
}

export const driver: Driver<Speaker> = {
  reset: () => { entities.clear(); },
  dispatch: (key, event: Event) => Effect.runSync(
    entityOf(key).send(event).pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))),
  ),
  observe: (key) => Effect.runSync(entityOf(key).get()),
};

export const options: Options<Speaker> = {
  keys: ["output-a"],
};
