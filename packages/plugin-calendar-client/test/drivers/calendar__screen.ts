// spec/calendar/screen/index.md, "Story: See my days"; spec/calendar/screen/index.md, "Moving to another day asks each source it may read for that day, and keeps a source's rows only while they are for that day"
import { Effect, Exit, Layer, Scope } from "effect";
import type { Driver, Options } from "../../gen/calendar__screen.conformance.ts";
import type { Calendar, Effect as ScreenEffect, Event } from "../../gen/calendar__screen.ts";
import { CalendarScreen } from "../../src/screen/machines.vibe";

interface Entry {
  readonly scope: Scope.Closeable;
  readonly machine: CalendarScreen.Machine.Shape;
  out: readonly ScreenEffect[];
}

const entries = new Map<string, Entry>();

async function entryFor(key: string): Promise<Entry> {
  const existing = entries.get(key);
  if (existing !== undefined) return existing;
  const scope = await Effect.runPromise(Scope.make());
  const built = await Effect.runPromise(Layer.buildWithScope(CalendarScreen.machine(), scope));
  const machine = built.mapUnsafe.get(CalendarScreen.Machine.key) as CalendarScreen.Machine.Shape;
  const created: Entry = { scope, machine, out: [] };
  entries.set(key, created);
  return created;
}

async function send(key: string, run: (machine: CalendarScreen.Machine.Shape) => Effect.Effect<{ readonly out: readonly ScreenEffect[] }, unknown>): Promise<"accepted" | "refused"> {
  const entry = await entryFor(key);
  const exit = await Effect.runPromise(Effect.exit(run(entry.machine)));
  if (Exit.isFailure(exit)) {
    entry.out = [];
    return "refused";
  }
  entry.out = exit.value.out;
  return "accepted";
}

export const driver: Driver<Calendar> = {
  async reset() {
    for (const entry of entries.values()) await Effect.runPromise(Scope.close(entry.scope, Exit.void));
    entries.clear();
  },
  dispatch: (key, event: Event) => send(key, (machine) => machine.send(event)),
  receive: (key, raw: unknown) => send(key, (machine) => machine.receive(raw)),
  observe: async (key) => Effect.runPromise((await entryFor(key)).machine.get()),
  observeOutput: async (key) => (await entryFor(key)).out,
};

export const options: Options<Calendar> = {
  keys: ["screen-a", "screen-b"],
};
