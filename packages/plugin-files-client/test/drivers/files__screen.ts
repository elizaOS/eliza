// spec/files/screen/index.md, "Story: Browse my storage"; spec/files/screen/index.md, "Story: Arrange and filter what I see"; spec/files/screen/index.md, "Story: Change my files"; spec/files/screen/index.md, "Story: Come back after a restart"
import { Effect, Layer } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver, Options } from "../../gen/files__screen.conformance.ts";
import type { Effect as FilesEffect, Event, Files } from "../../gen/files__screen.ts";
import { FilesBrowsing } from "../../src/screen/machines.vibe";
import * as From from "../../src/screen/senders.auth.vibe";

type Machine = FilesBrowsing.Machine.Shape;

let storeLayer: Layer.Layer<KeyValueStore.KeyValueStore> = KeyValueStore.layerMemory;
const machines = new Map<string, Machine>();
const outputs = new Map<string, readonly FilesEffect[]>();

const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work);

function senderOf(by: unknown) {
  if (by === "Owner") return From.owner;
  if (by === "Agent") return From.agent;
  if (by === "Phone") return From.phone;
  return undefined;
}

async function machineOf(key: string): Promise<Machine> {
  const existing = machines.get(key);
  if (existing !== undefined) return existing;
  const made = await run(
    Effect.gen(function* () { return yield* FilesBrowsing.Machine; }).pipe(
      Effect.provide(FilesBrowsing.stored(`files/screen/${key}`).pipe(Layer.provide(storeLayer))),
    ),
  );
  machines.set(key, made);
  return made;
}

async function sendRaw(key: string, raw: unknown, by: unknown): Promise<"accepted" | "refused"> {
  outputs.set(key, []);
  const sender = senderOf(by);
  if (sender === undefined) return "refused";
  const machine = await machineOf(key);
  const result = await run(
    machine.receive(raw, sender).pipe(
      Effect.map((moved) => {
        outputs.set(key, moved.out);
        return "accepted" as const;
      }),
      Effect.catch(() => Effect.succeed("refused" as const)),
    ),
  );
  return result;
}

export const driver: Driver<Files> = {
  reset() {
    machines.clear();
    outputs.clear();
    storeLayer = KeyValueStore.layerMemory;
  },
  dispatch: (key, event: Event, by) => sendRaw(key, event, by),
  receive: (key, raw, by) => sendRaw(key, raw, by),
  observe: async (key) => await run((await machineOf(key)).get()),
  observeOutput: (key) => outputs.get(key) ?? [],
};

export const options: Options<Files> = {
  keys: ["a", "b"],
};
