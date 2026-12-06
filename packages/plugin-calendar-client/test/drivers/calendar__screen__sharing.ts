// spec/calendar/screen/sharing.md, "Story: Choose the calendars and see the answer before it is shared"; spec/calendar/screen/sharing.md, "The sheet offers the phone's calendars with none ticked, reads only the ticked ones, and shares only a free or busy answer it showed"
import { Effect, Exit, Layer, Scope } from "effect";
import type { Driver, Options } from "../../gen/calendar__screen__sharing.conformance.ts";
import type { Availability, Event } from "../../gen/calendar__screen__sharing.ts";
import { CalendarSharing } from "../../src/screen/machines.vibe";

interface Entry {
  readonly scope: Scope.Closeable;
  readonly machine: CalendarSharing.Machine.Shape;
}

const entries = new Map<string, Entry>();

async function entryFor(key: string): Promise<Entry> {
  const existing = entries.get(key);
  if (existing !== undefined) return existing;
  const scope = await Effect.runPromise(Scope.make());
  const built = await Effect.runPromise(Layer.buildWithScope(CalendarSharing.machine(), scope));
  const machine = built.mapUnsafe.get(CalendarSharing.Machine.key) as CalendarSharing.Machine.Shape;
  const created: Entry = { scope, machine };
  entries.set(key, created);
  return created;
}

async function send(key: string, run: (machine: CalendarSharing.Machine.Shape) => Effect.Effect<unknown, unknown>): Promise<"accepted" | "refused"> {
  const entry = await entryFor(key);
  const exit = await Effect.runPromise(Effect.exit(run(entry.machine)));
  return Exit.isFailure(exit) ? "refused" : "accepted";
}

export const driver: Driver<Availability> = {
  async reset() {
    for (const entry of entries.values()) await Effect.runPromise(Scope.close(entry.scope, Exit.void));
    entries.clear();
  },
  dispatch: (key, event: Event) => send(key, (machine) => machine.send(event)),
  receive: (key, raw: unknown) => send(key, (machine) => machine.receive(raw)),
  observe: async (key) => Effect.runPromise((await entryFor(key)).machine.get()),
};

export const options: Options<Availability> = {
  keys: ["sharing-a", "sharing-b"],
};
