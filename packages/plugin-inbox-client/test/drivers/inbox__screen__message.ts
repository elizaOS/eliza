// spec/inbox/screen/message.md, "Story: Read a message"; spec/inbox/screen/message.md, "Story: Read a saved message offline"; spec/inbox/screen/message.md, "Story: Stay safe with what a message carries"; spec/inbox/screen/message.md, "Story: Ask the agent about a message"
import { Effect, Layer, ManagedRuntime } from "effect";
import { KeyValueStore } from "effect/persistence";
import type { Driver, Options } from "../../gen/inbox__screen__message.conformance.ts";
import type { MessageView } from "../../gen/inbox__screen__message.ts";
import { InboxMessage } from "../../src/index.vibe";

let storeLayer = KeyValueStore.layerMemory;
const runtimes = new Map<string, ManagedRuntime.ManagedRuntime<InboxMessage.Machine, unknown>>();
const outputs = new Map<string, unknown>();

const runtimeFor = (key: string) => {
  const found = runtimes.get(key);
  if (found) return found;
  const made = ManagedRuntime.make(Layer.provide(InboxMessage.stored(key), storeLayer));
  runtimes.set(key, made);
  return made;
};

async function runInput(key: string, input: unknown): Promise<"accepted" | "refused"> {
  const rt = runtimeFor(key);
  return rt.runPromise(Effect.gen(function* () {
    const machine = yield* InboxMessage.Machine;
    const outcome = yield* Effect.result(machine.receive(input));
    if (outcome._tag === "Failure") {
      outputs.set(key, []);
      return "refused" as const;
    }
    outputs.set(key, outcome.success.out);
    return "accepted" as const;
  }));
}

export const driver: Driver<MessageView> = {
  async reset() {
    for (const rt of runtimes.values()) await rt.dispose();
    runtimes.clear();
    outputs.clear();
    storeLayer = KeyValueStore.layerMemory;
  },
  dispatch: (key, event) => runInput(key, event),
  receive: (key, raw) => runInput(key, raw),
  observe: (key) => runtimeFor(key).runPromise(Effect.gen(function* () { const m = yield* InboxMessage.Machine; return yield* m.get(); })),
  observeOutput: (key) => outputs.get(key) ?? [],
};

export const options: Options<MessageView> = { keys: ["message-a", "message-b"] };
