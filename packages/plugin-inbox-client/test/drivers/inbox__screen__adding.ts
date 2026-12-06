// spec/inbox/screen/adding.md, "Story: Add files and people to my draft"
import { Effect, Layer, ManagedRuntime } from "effect";
import { KeyValueStore } from "effect/persistence";
import type { Driver, Options } from "../../gen/inbox__screen__adding.conformance.ts";
import type { Adding } from "../../gen/inbox__screen__adding.ts";
import { InboxAdding } from "../../src/index.vibe";

let storeLayer = KeyValueStore.layerMemory;
const runtimes = new Map<string, ManagedRuntime.ManagedRuntime<InboxAdding.Machine, unknown>>();
const outputs = new Map<string, unknown>();

const runtimeFor = (key: string) => {
  const found = runtimes.get(key);
  if (found) return found;
  const made = ManagedRuntime.make(Layer.provide(InboxAdding.stored(key), storeLayer));
  runtimes.set(key, made);
  return made;
};

async function runInput(key: string, input: unknown): Promise<"accepted" | "refused"> {
  const rt = runtimeFor(key);
  return rt.runPromise(Effect.gen(function* () {
    const machine = yield* InboxAdding.Machine;
    const outcome = yield* Effect.result(machine.receive(input));
    if (outcome._tag === "Failure") {
      outputs.set(key, []);
      return "refused" as const;
    }
    outputs.set(key, outcome.success.out);
    return "accepted" as const;
  }));
}

export const driver: Driver<Adding> = {
  async reset() {
    for (const rt of runtimes.values()) await rt.dispose();
    runtimes.clear();
    outputs.clear();
    storeLayer = KeyValueStore.layerMemory;
  },
  dispatch: (key, event) => runInput(key, event),
  receive: (key, raw) => runInput(key, raw),
  observe: (key) => runtimeFor(key).runPromise(Effect.gen(function* () { const m = yield* InboxAdding.Machine; return yield* m.get(); })),
  observeOutput: (key) => outputs.get(key) ?? [],
};

export const options: Options<Adding> = { keys: ["adding-a", "adding-b"] };
