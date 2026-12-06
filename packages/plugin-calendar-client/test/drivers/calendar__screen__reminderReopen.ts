// spec/calendar/screen/reminderReopen.md, "Story: Review reopening the selected reminder without an alert"; spec/calendar/screen/reminderReopen.md, "Confirm submits only the same reviewed reminder once"
import { Effect, Exit, Layer, Scope } from "effect";
import type { Driver, Options } from "../../gen/calendar__screen__reminderReopen.conformance.ts";
import type { Event, ReopenEffect, Reopening } from "../../gen/calendar__screen__reminderReopen.ts";
import { CalendarReminderReopen } from "../../src/screen/machines.vibe";

interface Entry {
  readonly scope: Scope.Closeable;
  readonly machine: CalendarReminderReopen.Machine.Shape;
  out: readonly ReopenEffect[];
}

const entries = new Map<string, Entry>();

async function entryFor(key: string): Promise<Entry> {
  const existing = entries.get(key);
  if (existing !== undefined) return existing;
  const scope = await Effect.runPromise(Scope.make());
  const built = await Effect.runPromise(Layer.buildWithScope(CalendarReminderReopen.machine(), scope));
  const machine = built.mapUnsafe.get(CalendarReminderReopen.Machine.key) as CalendarReminderReopen.Machine.Shape;
  const created: Entry = { scope, machine, out: [] };
  entries.set(key, created);
  return created;
}

async function send(key: string, run: (machine: CalendarReminderReopen.Machine.Shape) => Effect.Effect<{ readonly out: readonly ReopenEffect[] }, unknown>): Promise<"accepted" | "refused"> {
  const entry = await entryFor(key);
  const exit = await Effect.runPromise(Effect.exit(run(entry.machine)));
  if (Exit.isFailure(exit)) {
    entry.out = [];
    return "refused";
  }
  entry.out = exit.value.out;
  return "accepted";
}

export const driver: Driver<Reopening> = {
  async reset() {
    for (const entry of entries.values()) await Effect.runPromise(Scope.close(entry.scope, Exit.void));
    entries.clear();
  },
  dispatch: (key, event: Event) => send(key, (machine) => machine.send(event)),
  receive: (key, raw: unknown) => send(key, (machine) => machine.receive(raw)),
  observe: async (key) => Effect.runPromise((await entryFor(key)).machine.get()),
  observeOutput: async (key) => (await entryFor(key)).out,
};

export const options: Options<Reopening> = {
  keys: ["reopen-a", "reopen-b"],
};
