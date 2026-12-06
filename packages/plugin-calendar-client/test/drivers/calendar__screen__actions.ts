// spec/calendar/screen/actions.md, "Story: Let the agent change my phone's calendar only through my reviews"; spec/calendar/screen/actions.md, "There is no direct path: the only way in is the owner's card on the bound screen"
import { Effect, Exit, Layer, Scope } from "effect";
import type { Driver, Options } from "../../gen/calendar__screen__actions.conformance.ts";
import type { Actions, Event } from "../../gen/calendar__screen__actions.ts";
import { CalendarPhoneActions } from "../../src/screen/machines.vibe";

interface Entry {
  readonly scope: Scope.Closeable;
  readonly machine: CalendarPhoneActions.Machine.Shape;
}

const entries = new Map<string, Entry>();

async function entryFor(key: string): Promise<Entry> {
  const existing = entries.get(key);
  if (existing !== undefined) return existing;
  const scope = await Effect.runPromise(Scope.make());
  const built = await Effect.runPromise(Layer.buildWithScope(CalendarPhoneActions.machine(), scope));
  const machine = built.mapUnsafe.get(CalendarPhoneActions.Machine.key) as CalendarPhoneActions.Machine.Shape;
  const created: Entry = { scope, machine };
  entries.set(key, created);
  return created;
}

async function send(key: string, run: (machine: CalendarPhoneActions.Machine.Shape) => Effect.Effect<unknown, unknown>): Promise<"accepted" | "refused"> {
  const entry = await entryFor(key);
  const exit = await Effect.runPromise(Effect.exit(run(entry.machine)));
  return Exit.isFailure(exit) ? "refused" : "accepted";
}

export const driver: Driver<Actions> = {
  async reset() {
    for (const entry of entries.values()) await Effect.runPromise(Scope.close(entry.scope, Exit.void));
    entries.clear();
  },
  dispatch: (key, event: Event) => send(key, (machine) => machine.send(event)),
  receive: (key, raw: unknown) => send(key, (machine) => machine.receive(raw)),
  observe: async (key) => Effect.runPromise((await entryFor(key)).machine.get()),
};

export const options: Options<Actions> = {
  keys: ["phone-a", "phone-b"],
};
