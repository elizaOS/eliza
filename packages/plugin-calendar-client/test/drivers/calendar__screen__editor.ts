// spec/calendar/screen/editor.md, "Story: Write an event"; spec/calendar/screen/editor.md, "Story: Never create an event twice"; spec/calendar/screen/editor.md, "Story: Keep my draft through a restart"
import { Effect, Exit, Layer, Scope } from "effect";
import type { Driver, Options } from "../../gen/calendar__screen__editor.conformance.ts";
import type { Editor, Effect as EditorEffect, Event } from "../../gen/calendar__screen__editor.ts";
import { CalendarEditor } from "../../src/screen/machines.vibe";

interface Entry {
  readonly scope: Scope.Closeable;
  readonly machine: CalendarEditor.Machine.Shape;
  out: readonly EditorEffect[];
}

const entries = new Map<string, Entry>();

async function entryFor(key: string): Promise<Entry> {
  const existing = entries.get(key);
  if (existing !== undefined) return existing;
  const scope = await Effect.runPromise(Scope.make());
  const built = await Effect.runPromise(Layer.buildWithScope(CalendarEditor.machine(), scope));
  const machine = built.mapUnsafe.get(CalendarEditor.Machine.key) as CalendarEditor.Machine.Shape;
  const created: Entry = { scope, machine, out: [] };
  entries.set(key, created);
  return created;
}

async function send(key: string, run: (machine: CalendarEditor.Machine.Shape) => Effect.Effect<{ readonly out: readonly EditorEffect[] }, unknown>): Promise<"accepted" | "refused"> {
  const entry = await entryFor(key);
  const exit = await Effect.runPromise(Effect.exit(run(entry.machine)));
  if (Exit.isFailure(exit)) {
    entry.out = [];
    return "refused";
  }
  entry.out = exit.value.out;
  return "accepted";
}

export const driver: Driver<Editor> = {
  async reset() {
    for (const entry of entries.values()) await Effect.runPromise(Scope.close(entry.scope, Exit.void));
    entries.clear();
  },
  dispatch: (key, event: Event) => send(key, (machine) => machine.send(event)),
  receive: (key, raw: unknown) => send(key, (machine) => machine.receive(raw)),
  observe: async (key) => Effect.runPromise((await entryFor(key)).machine.get()),
  observeOutput: async (key) => (await entryFor(key)).out,
};

export const options: Options<Editor> = {
  keys: ["editor-a", "editor-b"],
};
