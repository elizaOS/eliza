// spec/assistant/evaluatorRunner.md, "Story: Prepare the evaluator batch without blocking peer callbacks"; spec/assistant/evaluatorRunner.md, "Story: Apply output in priority order under the original custody"
import type { Driver, Options } from "../../gen/assistant__evaluatorRunner.conformance.ts";
import type { Evaluators } from "../../gen/assistant__evaluatorRunner.ts";
import { evaluatorRunnerSession } from "../../src/evaluators/runner.vibe";
import { assistantSessionDriver } from "./_assistant-harness.ts";

export const driver: Driver<Evaluators> = assistantSessionDriver(evaluatorRunnerSession);
export const options: Options<Evaluators> = { keys: ["runner-a", "runner-b"] };
