// spec/files/screen/trash.md, "Story: Delete into the Trash"; spec/files/screen/trash.md, "Story: See what is in the Trash"; spec/files/screen/trash.md, "Story: Bring something back"; spec/files/screen/trash.md, "Story: Erase for good"; spec/files/screen/trash.md, "Story: Come back to the Trash after a restart"
import { Effect, Layer } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver, Options } from "../../gen/files__screen__trash.conformance.ts";
import type { Effect as TrashEffect, Event, Trash } from "../../gen/files__screen__trash.ts";
import { FilesTrash } from "../../src/screen/machines.vibe";
import * as From from "../../src/screen/senders.auth.vibe";

type Machine = FilesTrash.Machine.Shape;

let storeLayer: Layer.Layer<KeyValueStore.KeyValueStore> = KeyValueStore.layerMemory;
const machines = new Map<string, Machine>();
const outputs = new Map<string, readonly TrashEffect[]>();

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
    Effect.gen(function* () { return yield* FilesTrash.Machine; }).pipe(
      Effect.provide(FilesTrash.stored(`files/trash/${key}`).pipe(Layer.provide(storeLayer))),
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

export const driver: Driver<Trash> = {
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

export const options: Options<Trash> = {
  keys: ["a", "b"],
};
