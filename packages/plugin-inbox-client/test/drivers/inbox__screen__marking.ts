// spec/inbox/screen/marking.md, "Story: Mark mail read or unread"
import { Effect, Layer, ManagedRuntime } from "effect";
import { KeyValueStore } from "effect/persistence";
import type { Driver, Options } from "../../gen/inbox__screen__marking.conformance.ts";
import type { Marking } from "../../gen/inbox__screen__marking.ts";
import { InboxMarking, InboxSenders } from "../../src/index.vibe";

let storeLayer = KeyValueStore.layerMemory;
const runtimes = new Map<string, ManagedRuntime.ManagedRuntime<InboxMarking.Machine, unknown>>();
const outputs = new Map<string, unknown>();

const senderFor = (by: unknown) =>
  by === "Owner" ? InboxSenders.owner : by === "Agent" ? InboxSenders.agent : by === "World" ? InboxSenders.world : undefined;

const runtimeFor = (key: string) => {
  const found = runtimes.get(key);
  if (found) return found;
  const made = ManagedRuntime.make(Layer.provide(InboxMarking.stored(key), storeLayer));
  runtimes.set(key, made);
  return made;
};

async function runInput(key: string, input: unknown, by: unknown): Promise<"accepted" | "refused"> {
  const sender = senderFor(by);
  if (sender === undefined) {
    outputs.set(key, []);
    return "refused";
  }
  const rt = runtimeFor(key);
  return rt.runPromise(Effect.gen(function* () {
    const machine = yield* InboxMarking.Machine;
    const outcome = yield* Effect.result(machine.receive(input, sender));
    if (outcome._tag === "Failure") {
      outputs.set(key, []);
      return "refused" as const;
    }
    outputs.set(key, outcome.success.out);
    return "accepted" as const;
  }));
}

export const driver: Driver<Marking> = {
  async reset() {
    for (const rt of runtimes.values()) await rt.dispose();
    runtimes.clear();
    outputs.clear();
    storeLayer = KeyValueStore.layerMemory;
  },
  dispatch: (key, event, by) => runInput(key, event, by),
  receive: (key, raw, by) => runInput(key, raw, by),
  observe: (key) => runtimeFor(key).runPromise(Effect.gen(function* () { const m = yield* InboxMarking.Machine; return yield* m.get(); })),
  observeOutput: (key) => outputs.get(key) ?? [],
};

export const options: Options<Marking> = { keys: ["marking-a", "marking-b"] };
