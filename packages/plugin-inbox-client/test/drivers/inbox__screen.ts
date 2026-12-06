// spec/inbox/screen/index.md, "Story: See my mail"; spec/inbox/screen/index.md, "Story: Read further back"; spec/inbox/screen/index.md, "Story: Choose messages"; spec/inbox/screen/index.md, "Story: Connect Gmail and keep to its grant"; spec/inbox/screen/index.md, "Story: Tell Home what needs attention"
import { Effect, Layer, ManagedRuntime } from "effect";
import { KeyValueStore } from "effect/persistence";
import type { Driver, Options } from "../../gen/inbox__screen.conformance.ts";
import type { Mailbox } from "../../gen/inbox__screen.ts";
import { InboxScreen } from "../../src/index.vibe";

let storeLayer = KeyValueStore.layerMemory;
const runtimes = new Map<string, ManagedRuntime.ManagedRuntime<InboxScreen.Machine, unknown>>();
const outputs = new Map<string, unknown>();

const runtimeFor = (key: string) => {
  const found = runtimes.get(key);
  if (found) return found;
  const made = ManagedRuntime.make(Layer.provide(InboxScreen.stored(key), storeLayer));
  runtimes.set(key, made);
  return made;
};

async function runInput(key: string, input: unknown): Promise<"accepted" | "refused"> {
  const rt = runtimeFor(key);
  return rt.runPromise(Effect.gen(function* () {
    const machine = yield* InboxScreen.Machine;
    const outcome = yield* Effect.result(machine.receive(input));
    if (outcome._tag === "Failure") {
      outputs.set(key, []);
      return "refused" as const;
    }
    outputs.set(key, outcome.success.out);
    return "accepted" as const;
  }));
}

export const driver: Driver<Mailbox> = {
  async reset() {
    for (const rt of runtimes.values()) await rt.dispose();
    runtimes.clear();
    outputs.clear();
    storeLayer = KeyValueStore.layerMemory;
  },
  dispatch: (key, event) => runInput(key, event),
  receive: (key, raw) => runInput(key, raw),
  observe: (key) => runtimeFor(key).runPromise(Effect.gen(function* () { const m = yield* InboxScreen.Machine; return yield* m.get(); })),
  observeOutput: (key) => outputs.get(key) ?? [],
};

export const options: Options<Mailbox> = { keys: ["mailbox-a", "mailbox-b"] };
