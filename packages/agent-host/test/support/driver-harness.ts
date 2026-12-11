// spec/agent/host/process.md, "Story: Boot from a launch and serve only when ready"; spec/agent/access/transport.md, "Story: Answer each local request exactly once"
import { type Clock, Effect, Result } from "effect";
import type { AgentEvent, EventSubscriptions } from "../../src/access/events-port.vibe";

interface SyncMachine<S, E> {
  send(event: E): Effect.Effect<unknown, unknown>;
  get(): Effect.Effect<S>;
}

export function syncMachineDriver<S, E>(open: () => Effect.Effect<SyncMachine<S, E>>) {
  const held = new Map<string, SyncMachine<S, E>>();
  const forKey = (key: string): SyncMachine<S, E> => {
    let entry = held.get(key);
    if (entry === undefined) {
      entry = Effect.runSync(open());
      held.set(key, entry);
    }
    return entry;
  };
  return {
    reset: () => { held.clear(); },
    dispatch: (key: string, event: E): "accepted" | "refused" =>
      Result.isSuccess(Effect.runSync(Effect.result(forKey(key).send(event)))) ? "accepted" : "refused",
    observe: (key: string): S => Effect.runSync(forKey(key).get()),
  };
}

export function keyedOutputStore<M, Out>(open: () => M) {
  const held = new Map<string, { readonly target: M; out: readonly Out[] }>();
  const forKey = (key: string) => {
    let entry = held.get(key);
    if (entry === undefined) {
      entry = { target: open(), out: [] };
      held.set(key, entry);
    }
    return entry;
  };
  return {
    reset: () => { held.clear(); },
    forKey,
    observeOutput: (key: string): readonly Out[] => forKey(key).out,
  };
}

export function stepSyncOutput<Out>(
  entry: { out: readonly Out[] },
  effect: Effect.Effect<{ readonly out: readonly Out[] }, unknown>,
): "accepted" | "refused" {
  const outcome = Effect.runSync(Effect.result(effect));
  if (Result.isFailure(outcome)) {
    entry.out = [];
    return "refused";
  }
  entry.out = outcome.success.out;
  return "accepted";
}

export function fixedClock(now: () => number): Clock.Clock {
  return {
    currentTimeMillisUnsafe: () => now(),
    currentTimeMillis: Effect.sync(() => now()),
    currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
    sleep: () => Effect.void,
  };
}

export function eventHub(options: { readonly rejectUnknown?: boolean } = {}) {
  const feeds = new Set<(event: AgentEvent | undefined) => void>();
  const subscriptions: EventSubscriptions = {
    subscribe: (request, signal) => {
      if (options.rejectUnknown && request.streams.includes("unknown")) return { kind: "refused", reason: "unknown_stream" };
      const queue: (AgentEvent | undefined)[] = [];
      let wake: (() => void) | undefined;
      const deliver = (event: AgentEvent | undefined) => { queue.push(event); wake?.(); };
      feeds.add(deliver);
      signal.addEventListener("abort", () => { feeds.delete(deliver); deliver(undefined); }, { once: true });
      return {
        [Symbol.asyncIterator]: () => ({
          next: async (): Promise<IteratorResult<AgentEvent>> => {
            while (queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
            const event = queue.shift();
            return event === undefined ? { done: true, value: undefined } : { done: false, value: event };
          },
        }),
      };
    },
  };
  return { subscriptions, open: () => feeds.size, publish: (event: AgentEvent) => { for (const deliver of feeds) deliver(event); } };
}

export const answerTagSurvivors: readonly string[] = [
  "Call useState<Answer>(null) before the 2 effects.",
  "It returns Promise<Answer> in 2 places.",
  "Here are 2 lines:\n```xml\n<answer>42</answer>\n```",
  "See [answer](https://example.com/a) for 2 examples.",
  "Type `[answer]` or `<promise>` to tag 2 replies.",
  "Wrap it as `<answer>42</answer>` in 2 places.",
  "Use ``a ` <answer> b`` in 2 places.",
  "Here are 2 lines:\n~~~xml\n<answer>42</answer>\n~~~",
  "See [answer][1] for 2 examples.\n\n[1]: https://example.com/a",
  "Sure.\n[answer] Paris has about 2 million people. [answer]",
  "Sure.\n[answer]\nSantiago has about 6 million people.",
];

export function benchTracker() {
  const calls: string[] = [];
  const aborts: string[] = [];
  const waiting = new Map<string, PromiseWithResolvers<void>>();
  const entered = (name: string) => {
    calls.push(name);
    const signal = waiting.get(name) ?? Promise.withResolvers<void>();
    waiting.set(name, signal);
    signal.resolve();
  };
  const held = (name: string) => (input: { readonly signal: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
    entered(name);
    input.signal.addEventListener("abort", () => {
      aborts.push(name);
      const reason: unknown = input.signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason)));
    }, { once: true });
  });
  const started = (name: string) => {
    const signal = waiting.get(name) ?? Promise.withResolvers<void>();
    waiting.set(name, signal);
    return signal.promise;
  };
  return { calls, aborts, entered, held, started };
}
