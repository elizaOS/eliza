// spec/assistant/routines.md, "Story: Keep my habits on their cadence"
import type { Driver, Options } from "../../gen/assistant__routines.conformance.ts";
import type { Routines } from "../../gen/assistant__routines.ts";
import { routineStateOf, routineStep } from "../../src/routines.vibe";
import { assistantStoreDriver } from "./_assistant-harness.ts";

export const driver: Driver<Routines> & AsyncDisposable = assistantStoreDriver(routineStep, routineStateOf);
export const options: Options<Routines> = { keys: ["routine-a", "routine-b"] };
