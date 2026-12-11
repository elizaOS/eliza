// spec/inbox/triage.md, "Story: Triage cross-channel messages once and never double-send a reply"; spec/inbox/triage.md, "Each source message has at most one triage entry and a reply send claims once"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/inbox__triage.conformance.ts";
import type { TriageQueue } from "../../gen/inbox__triage.ts";
import { triageQueueSession, type TriageQueueSession } from "../../src/inbox/repository.vibe";

const queues = new Map<string, TriageQueueSession>();

const queueFor = (key: string): TriageQueueSession => {
  const found = queues.get(key);
  if (found) return found;
  const made = Effect.runSync(triageQueueSession());
  queues.set(key, made);
  return made;
};

export const driver: Driver<TriageQueue> = {
  reset: () => { queues.clear(); },
  dispatch: (key, event) => Effect.runSync(queueFor(key).step(event)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(queueFor(key).state()),
};

export const options: Options<TriageQueue> = { keys: ["agent-a", "agent-b"] };
