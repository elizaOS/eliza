// spec/files/screen/preview.md, "Story: Look at a file"; spec/files/screen/preview.md, "Story: Act on the file I am looking at"; spec/files/screen/preview.md, "Story: Get a file back when access was lost"; spec/files/screen/preview.md, "Story: Come back to a preview after a restart"
import { Effect, Layer } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver, Options } from "../../gen/files__screen__preview.conformance.ts";
import type { Effect as PreviewEffect, Event, Preview } from "../../gen/files__screen__preview.ts";
import { FilesPreview } from "../../src/screen/machines.vibe";
import * as From from "../../src/screen/senders.auth.vibe";

type Machine = FilesPreview.Machine.Shape;

let storeLayer: Layer.Layer<KeyValueStore.KeyValueStore> = KeyValueStore.layerMemory;
const machines = new Map<string, Machine>();
const outputs = new Map<string, readonly PreviewEffect[]>();

const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work);

function senderOf(by: unknown) {
  if (by === "Owner") return From.owner;
  if (by === "Phone") return From.phone;
  return undefined;
}

async function machineOf(key: string): Promise<Machine> {
  const existing = machines.get(key);
  if (existing !== undefined) return existing;
  const made = await run(
    Effect.gen(function* () { return yield* FilesPreview.Machine; }).pipe(
      Effect.provide(FilesPreview.stored(`files/preview/${key}`).pipe(Layer.provide(storeLayer))),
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
  return await run(
    machine.receive(raw, sender).pipe(
      Effect.map((moved) => {
        outputs.set(key, moved.out);
        return "accepted" as const;
      }),
      Effect.catch(() => Effect.succeed("refused" as const)),
    ),
  );
}

export const driver: Driver<Preview> = {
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

export const options: Options<Preview> = {
  keys: ["a", "b"],
};
