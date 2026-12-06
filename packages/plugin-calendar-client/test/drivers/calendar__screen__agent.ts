// spec/calendar/screen/agent.md, "Story: Approve what the agent changes"; spec/calendar/screen/agent.md, "Story: Know what the agent's change did"
import { Effect, Exit, Layer, Scope } from "effect";
import type { Driver, Options } from "../../gen/calendar__screen__agent.conformance.ts";
import type { AgentCalendar, Effect as AgentEffect, Event } from "../../gen/calendar__screen__agent.ts";
import { CalendarAgentChanges } from "../../src/screen/machines.vibe";
import { agent, owner, world } from "../../src/screen/senders.auth.vibe";

interface Entry {
  readonly scope: Scope.Closeable;
  readonly machine: CalendarAgentChanges.Machine.Shape;
  out: readonly AgentEffect[];
}

const entries = new Map<string, Entry>();

function signed(by: unknown) {
  if (by === "Owner") return owner;
  if (by === "Agent") return agent;
  if (by === "World") return world;
  return undefined;
}

async function entryFor(key: string): Promise<Entry> {
  const existing = entries.get(key);
  if (existing !== undefined) return existing;
  const scope = await Effect.runPromise(Scope.make());
  const built = await Effect.runPromise(Layer.buildWithScope(CalendarAgentChanges.machine(), scope));
  const machine = built.mapUnsafe.get(CalendarAgentChanges.Machine.key) as CalendarAgentChanges.Machine.Shape;
  const created: Entry = { scope, machine, out: [] };
  entries.set(key, created);
  return created;
}

async function send(key: string, input: unknown, by: unknown): Promise<"accepted" | "refused"> {
  const entry = await entryFor(key);
  const sender = signed(by);
  if (sender === undefined) {
    entry.out = [];
    return "refused";
  }
  const exit = await Effect.runPromise(Effect.exit(entry.machine.receive(input, sender)));
  if (Exit.isFailure(exit)) {
    entry.out = [];
    return "refused";
  }
  entry.out = exit.value.out;
  return "accepted";
}

export const driver: Driver<AgentCalendar> = {
  async reset() {
    for (const entry of entries.values()) await Effect.runPromise(Scope.close(entry.scope, Exit.void));
    entries.clear();
  },
  dispatch: (key, event: Event, by?: unknown) => send(key, event, by),
  receive: (key, raw: unknown, by?: unknown) => send(key, raw, by),
  observe: async (key) => Effect.runPromise((await entryFor(key)).machine.get()),
  observeOutput: async (key) => (await entryFor(key)).out,
};

export const options: Options<AgentCalendar> = {
  keys: ["agent-a", "agent-b"],
};
