// spec/reminders/app.md, "Story: Organize reminders across smart views and custom lists"; spec/reminders/app.md, "Story: Create, update, flag, move, complete and delete reminders with Undo"; spec/reminders/app.md, "Story: Sync with the resident agent and recover across restarts"
import { Effect, ManagedRuntime } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver, Options } from "../../gen/reminders__app.conformance.ts";
import type { Effect as AppEffect, Event, Reminders } from "../../gen/reminders__app.ts";
import { RemindersScreen } from "../../src/index.vibe";

let runtime = ManagedRuntime.make(KeyValueStore.layerMemory);
const outputs = new Map<string, readonly AppEffect[]>();

function runStored<A, E>(key: string, work: Effect.Effect<A, E, RemindersScreen.Machine>): Promise<A> {
  return runtime.runPromise(Effect.provide(work, RemindersScreen.stored(key)));
}

export const driver: Driver<Reminders> & AsyncDisposable = {
  async reset() {
    await runtime.dispose();
    outputs.clear();
    runtime = ManagedRuntime.make(KeyValueStore.layerMemory);
  },
  dispatch(key: string, event: Event) {
    return runStored(
      key,
      Effect.flatMap(RemindersScreen.Machine, (machine) => machine.send(event)).pipe(
        Effect.map((moved) => {
          outputs.set(key, moved.out);
          return "accepted" as const;
        }),
        Effect.catchTag("Rejected", () => {
          outputs.set(key, []);
          return Effect.succeed("refused" as const);
        }),
      ),
    );
  },
  receive(key: string, raw: unknown) {
    return runStored(
      key,
      Effect.flatMap(RemindersScreen.Machine, (machine) => machine.receive(raw)).pipe(
        Effect.map((moved) => {
          outputs.set(key, moved.out);
          return "accepted" as const;
        }),
        Effect.catchTags({
          NotAnEvent: () => {
            outputs.set(key, []);
            return Effect.succeed("refused" as const);
          },
          Rejected: () => {
            outputs.set(key, []);
            return Effect.succeed("refused" as const);
          },
        }),
      ),
    );
  },
  observe(key: string) {
    return runStored(key, Effect.flatMap(RemindersScreen.Machine, (machine) => machine.get()));
  },
  observeOutput(key: string) {
    return outputs.get(key) ?? [];
  },
  async [Symbol.asyncDispose]() {
    outputs.clear();
    await runtime.dispose();
  },
};

export const options: Options<Reminders> = { keys: ["device-a", "device-b"] };
