// spec/files/screen/destination.md, "Story: Choose a destination"
import { Effect, Layer } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver, Options } from "../../gen/files__screen__destination.conformance.ts";
import type { Event, Sheet } from "../../gen/files__screen__destination.ts";
import { FilesDestination } from "../../src/screen/machines.vibe";

type Machine = FilesDestination.Machine.Shape;

let storeLayer: Layer.Layer<KeyValueStore.KeyValueStore> = KeyValueStore.layerMemory;
const machines = new Map<string, Machine>();

const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work);

async function machineOf(key: string): Promise<Machine> {
  const existing = machines.get(key);
  if (existing !== undefined) return existing;
  const made = await run(
    Effect.gen(function* () { return yield* FilesDestination.Machine; }).pipe(
      Effect.provide(FilesDestination.stored(`files/destination/${key}`).pipe(Layer.provide(storeLayer))),
    ),
  );
  machines.set(key, made);
  return made;
}

async function sendRaw(key: string, raw: unknown): Promise<"accepted" | "refused"> {
  const machine = await machineOf(key);
  return await run(
    machine.receive(raw).pipe(
      Effect.as("accepted" as const),
      Effect.catch(() => Effect.succeed("refused" as const)),
    ),
  );
}

export const driver: Driver<Sheet> = {
  reset() {
    machines.clear();
    storeLayer = KeyValueStore.layerMemory;
  },
  dispatch: (key, event: Event) => sendRaw(key, event),
  receive: (key, raw) => sendRaw(key, raw),
  observe: async (key) => await run((await machineOf(key)).get()),
};

export const options: Options<Sheet> = {
  keys: ["a", "b"],
};
