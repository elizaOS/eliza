// spec/assistant/evaluatorProgress.md, "Story: Resume validated output without redoing its inference"; spec/assistant/evaluatorProgress.md, "Story: Retire stale evidence with a recoverable audit record"
import type { Driver, Options } from "../../gen/assistant__evaluatorProgress.conformance.ts";
import type { EvaluatorProgress } from "../../gen/assistant__evaluatorProgress.ts";
import { evaluatorProgressState, evaluatorProgressStep, type ProgressScope } from "../../src/evaluators/progress.vibe";
import { assistantStoreDriver } from "./_assistant-harness.ts";

const scopeFor = (key: string): ProgressScope => ({
  agentId: "agent",
  roomId: `room-${key}`,
  entityId: "owner",
  evaluator: "progress",
  schemaVersion: 1,
});

export const driver: Driver<EvaluatorProgress> & AsyncDisposable = assistantStoreDriver(
  (key, event) => evaluatorProgressStep(scopeFor(key), event),
  (key) => evaluatorProgressState(scopeFor(key)),
);

export const options: Options<EvaluatorProgress> = { keys: ["progress-a", "progress-b"] };
