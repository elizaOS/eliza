// spec/inbox/screen/shelf.md, "Story: Keep drafts set aside"
import { Effect, Layer, ManagedRuntime } from "effect";
import { KeyValueStore } from "effect/persistence";
import type { Driver, Options } from "../../gen/inbox__screen__shelf.conformance.ts";
import type { Shelf } from "../../gen/inbox__screen__shelf.ts";
import { InboxShelf } from "../../src/index.vibe";

let storeLayer = KeyValueStore.layerMemory;
const runtimes = new Map<string, ManagedRuntime.ManagedRuntime<InboxShelf.Machine, unknown>>();

const runtimeFor = (key: string) => {
  const found = runtimes.get(key);
  if (found) return found;
  const made = ManagedRuntime.make(Layer.provide(InboxShelf.stored(key), storeLayer));
  runtimes.set(key, made);
  return made;
};

async function runInput(key: string, input: unknown): Promise<"accepted" | "refused"> {
  const rt = runtimeFor(key);
  return rt.runPromise(Effect.gen(function* () {
    const machine = yield* InboxShelf.Machine;
    const outcome = yield* Effect.result(machine.receive(input));
    return outcome._tag === "Failure" ? ("refused" as const) : ("accepted" as const);
  }));
}

export const driver: Driver<Shelf> = {
  async reset() {
    for (const rt of runtimes.values()) await rt.dispose();
    runtimes.clear();
    storeLayer = KeyValueStore.layerMemory;
  },
  dispatch: (key, event) => runInput(key, event),
  receive: (key, raw) => runInput(key, raw),
  observe: (key) => runtimeFor(key).runPromise(Effect.gen(function* () { const m = yield* InboxShelf.Machine; return yield* m.get(); })),
};

export const options: Options<Shelf> = { keys: ["shelf-a", "shelf-b"] };
