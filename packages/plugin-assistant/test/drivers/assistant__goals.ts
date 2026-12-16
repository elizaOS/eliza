// spec/assistant/goals.md, "Story: Keep my goals and check in on them when I asked"
import type { Driver, Options } from "../../gen/assistant__goals.conformance.ts";
import type { Goal } from "../../gen/assistant__goals.ts";
import { goalStateOf, goalStep } from "../../src/goals.vibe";
import { assistantStoreDriver } from "./_assistant-harness.ts";

export const driver: Driver<Goal> & AsyncDisposable = assistantStoreDriver(goalStep, goalStateOf);
export const options: Options<Goal> = { keys: ["goal-a", "goal-b"] };
