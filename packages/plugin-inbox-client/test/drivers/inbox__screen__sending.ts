// spec/inbox/screen/sending.md, "Story: Send a draft I reviewed"; spec/inbox/screen/sending.md, "Story: Save my draft to Gmail, or delete it there, knowingly"; spec/inbox/screen/sending.md, "Story: Archive or trash mail, with Undo"; spec/inbox/screen/sending.md, "Story: Restore mail I archived or trashed"; spec/inbox/screen/sending.md, "Story: Change the stars or read state of selected mail"; spec/inbox/screen/sending.md, "Story: Start over"
import { Effect, Layer, ManagedRuntime } from "effect";
import { KeyValueStore } from "effect/persistence";
import type { Driver, Options } from "../../gen/inbox__screen__sending.conformance.ts";
import type { Operations } from "../../gen/inbox__screen__sending.ts";
import { InboxOperations, InboxSenders } from "../../src/index.vibe";

let storeLayer = KeyValueStore.layerMemory;
const runtimes = new Map<string, ManagedRuntime.ManagedRuntime<InboxOperations.Machine, unknown>>();
const outputs = new Map<string, unknown>();

const senderFor = (by: unknown) =>
  by === "Owner" ? InboxSenders.owner : by === "Agent" ? InboxSenders.agent : by === "World" ? InboxSenders.world : undefined;

const runtimeFor = (key: string) => {
  const found = runtimes.get(key);
  if (found) return found;
  const made = ManagedRuntime.make(Layer.provide(InboxOperations.stored(key), storeLayer));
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
    const machine = yield* InboxOperations.Machine;
    const outcome = yield* Effect.result(machine.receive(input, sender));
    if (outcome._tag === "Failure") {
      outputs.set(key, []);
      return "refused" as const;
    }
    outputs.set(key, outcome.success.out);
    return "accepted" as const;
  }));
}

export const driver: Driver<Operations> = {
  async reset() {
    for (const rt of runtimes.values()) await rt.dispose();
    runtimes.clear();
    outputs.clear();
    storeLayer = KeyValueStore.layerMemory;
  },
  dispatch: (key, event, by) => runInput(key, event, by),
  receive: (key, raw, by) => runInput(key, raw, by),
  observe: (key) => runtimeFor(key).runPromise(Effect.gen(function* () { const m = yield* InboxOperations.Machine; return yield* m.get(); })),
  observeOutput: (key) => outputs.get(key) ?? [],
};

export const options: Options<Operations> = { keys: ["sending-a", "sending-b"] };
