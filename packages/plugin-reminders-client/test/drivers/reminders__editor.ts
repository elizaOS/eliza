// spec/reminders/editor.md, "Story: Create and edit a reminder safely"
import { Effect, ManagedRuntime } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver, Options } from "../../gen/reminders__editor.conformance.ts";
import type { Editor, Event } from "../../gen/reminders__editor.ts";
import { ReminderEditor } from "../../src/index.vibe";

let runtime = ManagedRuntime.make(KeyValueStore.layerMemory);

function runStored<A, E>(key: string, work: Effect.Effect<A, E, ReminderEditor.Machine>): Promise<A> {
  return runtime.runPromise(Effect.provide(work, ReminderEditor.stored(key)));
}

export const driver: Driver<Editor> & AsyncDisposable = {
  async reset() {
    await runtime.dispose();
    runtime = ManagedRuntime.make(KeyValueStore.layerMemory);
  },
  dispatch(key: string, event: Event) {
    return runStored(
      key,
      Effect.flatMap(ReminderEditor.Machine, (machine) => machine.send(event)).pipe(
        Effect.as("accepted" as const),
        Effect.catchTag("Rejected", () => Effect.succeed("refused" as const)),
      ),
    );
  },
  receive(key: string, raw: unknown) {
    return runStored(
      key,
      Effect.flatMap(ReminderEditor.Machine, (machine) => machine.receive(raw)).pipe(
        Effect.as("accepted" as const),
        Effect.catchTags({
          NotAnEvent: () => Effect.succeed("refused" as const),
          Rejected: () => Effect.succeed("refused" as const),
        }),
      ),
    );
  },
  observe(key: string) {
    return runStored(key, Effect.flatMap(ReminderEditor.Machine, (machine) => machine.get()));
  },
  async [Symbol.asyncDispose]() {
    await runtime.dispose();
  },
};

export const options: Options<Editor> = { keys: ["editor-a", "editor-b"] };
