// spec/browser/inference.md, "Story: Send each model call through my account's route with private text removed, and drop stale results"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/browser__inference.conformance.ts";
import type { Inference } from "../../gen/browser__inference.ts";
import { makeInferenceSession, type InferenceSession } from "../../src/inference.vibe";

const sessions = new Map<string, InferenceSession>();

const sessionFor = (key: string): InferenceSession => {
  const existing = sessions.get(key);
  if (existing !== undefined) return existing;
  const created = Effect.runSync(makeInferenceSession());
  sessions.set(key, created);
  return created;
};

export const driver: Driver<Inference> = {
  reset: () => {
    sessions.clear();
  },
  dispatch: (key, event) =>
    Effect.runSync(sessionFor(key).step(event)) === undefined ? "refused" : "accepted",
  receive: (key, raw) =>
    Effect.runSync(sessionFor(key).receive(raw)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(sessionFor(key).state()),
};

export const options: Options<Inference> = { keys: ["look-a", "look-b"] };
