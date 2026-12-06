// spec/agent/storage/database.md, "Story: Keep the agent's records in one store that never loses a committed write"; spec/agent/storage/database.md, "Story: Forget old logs on schedule"
import { Effect, Result } from "effect";
import type { Driver, Options } from "../../gen/agent__storage__database.conformance.ts";
import type { Store } from "../../gen/agent__storage__database.ts";
import { openStorageLifecycle } from "../../src/storage/migrate.vibe";

type Storage = Effect.Success<ReturnType<typeof openStorageLifecycle>>;

const held = new Map<string, Storage>();

const heldFor = (key: string): Storage => {
  const found = held.get(key);
  if (found !== undefined) return found;
  const made = Effect.runSync(openStorageLifecycle());
  held.set(key, made);
  return made;
};

export const driver: Driver<Store> = {
  reset: () => { held.clear(); },
  dispatch: (key, event) => {
    const outcome = Effect.runSync(Effect.result(heldFor(key).send(event)));
    return Result.isSuccess(outcome) ? "accepted" : "refused";
  },
  observe: (key) => Effect.runSync(heldFor(key).get()),
};

export const options: Options<Store> = { keys: ["a", "b"] };
