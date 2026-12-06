// spec/reminders/alerts.md, "Story: Alert on due reminders and act from the banner"
import { Effect, ManagedRuntime } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver, Options } from "../../gen/reminders__alerts.conformance.ts";
import type { AlertEffect, Alerts, Event } from "../../gen/reminders__alerts.ts";
import { ReminderAlerts } from "../../src/index.vibe";

let runtime = ManagedRuntime.make(KeyValueStore.layerMemory);
const outputs = new Map<string, readonly AlertEffect[]>();

function runStored<A, E>(key: string, work: Effect.Effect<A, E, ReminderAlerts.Machine>): Promise<A> {
  return runtime.runPromise(Effect.provide(work, ReminderAlerts.stored(key)));
}

export const driver: Driver<Alerts> & AsyncDisposable = {
  async reset() {
    await runtime.dispose();
    outputs.clear();
    runtime = ManagedRuntime.make(KeyValueStore.layerMemory);
  },
  dispatch(key: string, event: Event) {
    return runStored(
      key,
      Effect.flatMap(ReminderAlerts.Machine, (machine) => machine.send(event)).pipe(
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
      Effect.flatMap(ReminderAlerts.Machine, (machine) => machine.receive(raw)).pipe(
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
    return runStored(key, Effect.flatMap(ReminderAlerts.Machine, (machine) => machine.get()));
  },
  observeOutput(key: string) {
    return outputs.get(key) ?? [];
  },
  async [Symbol.asyncDispose]() {
    outputs.clear();
    await runtime.dispose();
  },
};

export const options: Options<Alerts> = { keys: ["device-a", "device-b"] };
