// spec/localInference/speechRoute.md, "Story: Hear a reply on the admitted speech route"; spec/localInference/speechOutput.md, "Story: Speak a reply without cutting off what is playing"
import { Deferred, Effect, Fiber, type ManagedRuntime } from "effect";

export interface KeyedHarness<Event, State> {
  dispatch(event: Event): Promise<"accepted" | "refused">;
  observe(): Promise<State>;
  dispose(): Promise<void>;
}

export function raceEntered<A, B, E, R>(
  runtime: ManagedRuntime.ManagedRuntime<R, never>,
  entered: Deferred.Deferred<A>,
  fiber: Fiber.Fiber<B, E>,
): Promise<"accepted" | "refused"> {
  return runtime.runPromise(
    Effect.race(
      Effect.map(Deferred.await(entered), () => "accepted" as const),
      Effect.map(Fiber.await(fiber), () => "refused" as const),
    ),
  );
}

export function makeKeyedDriver<Event, State>(create: () => KeyedHarness<Event, State>) {
  const harnesses = new Map<string, KeyedHarness<Event, State>>();

  function harnessOf(key: string): KeyedHarness<Event, State> {
    let existing = harnesses.get(key);
    if (existing === undefined) {
      existing = create();
      harnesses.set(key, existing);
    }
    return existing;
  }

  async function clearAll(): Promise<void> {
    for (const h of harnesses.values()) {
      await h.dispose();
    }
    harnesses.clear();
  }

  return {
    reset: clearAll,
    dispatch: (key: string, event: Event) => harnessOf(key).dispatch(event),
    observe: (key: string) => harnessOf(key).observe(),
    [Symbol.asyncDispose]: clearAll,
  };
}
