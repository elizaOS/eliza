// spec/calendar/screen/link.md, "Story: Link a Google calendar I can write to, and be told it is synced only when it is"; spec/calendar/screen/link.md, "Story: Disconnect Google from Calendar without leaving sync running"
import { Effect, Exit, Layer, Scope } from "effect";
import type { Driver, Options } from "../../gen/calendar__screen__link.conformance.ts";
import type { Effect as LinkEffect, Event, Link } from "../../gen/calendar__screen__link.ts";
import { CalendarLink } from "../../src/screen/machines.vibe";

interface Entry {
  readonly scope: Scope.Closeable;
  readonly machine: CalendarLink.Machine.Shape;
  out: readonly LinkEffect[];
}

const entries = new Map<string, Entry>();

async function entryFor(key: string): Promise<Entry> {
  const existing = entries.get(key);
  if (existing !== undefined) return existing;
  const scope = await Effect.runPromise(Scope.make());
  const built = await Effect.runPromise(Layer.buildWithScope(CalendarLink.machine(), scope));
  const machine = built.mapUnsafe.get(CalendarLink.Machine.key) as CalendarLink.Machine.Shape;
  const created: Entry = { scope, machine, out: [] };
  entries.set(key, created);
  return created;
}

async function send(key: string, run: (machine: CalendarLink.Machine.Shape) => Effect.Effect<{ readonly out: readonly LinkEffect[] }, unknown>): Promise<"accepted" | "refused"> {
  const entry = await entryFor(key);
  const exit = await Effect.runPromise(Effect.exit(run(entry.machine)));
  if (Exit.isFailure(exit)) {
    entry.out = [];
    return "refused";
  }
  entry.out = exit.value.out;
  return "accepted";
}

export const driver: Driver<Link> = {
  async reset() {
    for (const entry of entries.values()) await Effect.runPromise(Scope.close(entry.scope, Exit.void));
    entries.clear();
  },
  dispatch: (key, event: Event) => send(key, (machine) => machine.send(event)),
  receive: (key, raw: unknown) => send(key, (machine) => machine.receive(raw)),
  observe: async (key) => Effect.runPromise((await entryFor(key)).machine.get()),
  observeOutput: async (key) => (await entryFor(key)).out,
};

export const options: Options<Link> = {
  keys: ["link-a", "link-b"],
};
