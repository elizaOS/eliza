import { Effect, Fiber } from "effect";

export interface SyncMachine<S, E> {
  readonly get: () => Effect.Effect<S>;
  readonly send: (event: E) => Effect.Effect<unknown, unknown>;
}

export function screenMachineDriver<S, E>(make: (key: string) => Effect.Effect<SyncMachine<S, E>, unknown>) {
  const entities = new Map<string, SyncMachine<S, E>>();
  const entityOf = (key: string): SyncMachine<S, E> => {
    const existing = entities.get(key);
    if (existing !== undefined) return existing;
    const made = Effect.runSync(make(key));
    entities.set(key, made);
    return made;
  };
  return {
    reset: () => {
      entities.clear();
    },
    dispatch: (key: string, event: E): "accepted" | "refused" =>
      Effect.runSync(
        entityOf(key).send(event).pipe(
          Effect.as("accepted" as const),
          Effect.catch(() => Effect.succeed("refused" as const)),
        ),
      ),
    observe: (key: string): S => Effect.runSync(entityOf(key).get()),
  };
}

export function asyncMachineDriver<T extends { readonly machine: { readonly get: () => Effect.Effect<S> } }, S, E>(
  entities: Map<string, T>,
  entityOf: (key: string) => T,
  dispatch: (key: string, event: E) => Promise<"accepted" | "refused">,
  fiberOf: (entity: T) => Fiber.Fiber<unknown, unknown> | undefined,
) {
  return {
    async reset() {
      for (const entity of entities.values()) {
        const fiber = fiberOf(entity);
        if (fiber !== undefined) await Effect.runPromise(Fiber.interrupt(fiber));
      }
      entities.clear();
    },
    dispatch,
    observe: (key: string): Promise<S> => Effect.runPromise(entityOf(key).machine.get()),
  };
}
