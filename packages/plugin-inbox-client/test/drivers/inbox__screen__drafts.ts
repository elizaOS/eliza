// spec/inbox/screen/drafts.md, "Story: Write a message"; spec/inbox/screen/drafts.md, "Story: Hand a draft to an operation and hear how it ended"; spec/inbox/screen/drafts.md, "Story: Find out whether a send went"; spec/inbox/screen/drafts.md, "Story: Save my draft to Gmail and recover from a clash"; spec/inbox/screen/drafts.md, "Story: Edit a draft saved in Gmail"; spec/inbox/screen/drafts.md, "Story: Set a draft aside or discard it"; spec/inbox/screen/drafts.md, "Story: Keep the drafts the earlier version kept"
import { Effect, Layer, ManagedRuntime } from "effect";
import { KeyValueStore } from "effect/persistence";
import type { Driver, Options } from "../../gen/inbox__screen__drafts.conformance.ts";
import type { Composer } from "../../gen/inbox__screen__drafts.ts";
import { InboxDrafts, InboxSenders } from "../../src/index.vibe";

let storeLayer = KeyValueStore.layerMemory;
const runtimes = new Map<string, ManagedRuntime.ManagedRuntime<InboxDrafts.Machine, unknown>>();
const outputs = new Map<string, unknown>();

const senderFor = (by: unknown) =>
  by === "Owner" ? InboxSenders.owner : by === "Agent" ? InboxSenders.agent : by === "World" ? InboxSenders.world : undefined;

const runtimeFor = (key: string) => {
  const found = runtimes.get(key);
  if (found) return found;
  const made = ManagedRuntime.make(Layer.provide(InboxDrafts.stored(key), storeLayer));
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
    const machine = yield* InboxDrafts.Machine;
    const outcome = yield* Effect.result(machine.receive(input, sender));
    if (outcome._tag === "Failure") {
      outputs.set(key, []);
      return "refused" as const;
    }
    outputs.set(key, outcome.success.out);
    return "accepted" as const;
  }));
}

export const driver: Driver<Composer> = {
  async reset() {
    for (const rt of runtimes.values()) await rt.dispose();
    runtimes.clear();
    outputs.clear();
    storeLayer = KeyValueStore.layerMemory;
  },
  dispatch: (key, event, by) => runInput(key, event, by),
  receive: (key, raw, by) => runInput(key, raw, by),
  observe: (key) => runtimeFor(key).runPromise(Effect.gen(function* () { const m = yield* InboxDrafts.Machine; return yield* m.get(); })),
  observeOutput: (key) => outputs.get(key) ?? [],
};

export const options: Options<Composer> = { keys: ["drafts-a", "drafts-b"] };
