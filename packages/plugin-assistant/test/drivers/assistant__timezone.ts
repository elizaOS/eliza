// spec/assistant/timezone.md, "Story: Run my day on my own clock"
import type { Driver, Options } from "../../gen/assistant__timezone.conformance.ts";
import type { OwnerTimezone } from "../../gen/assistant__timezone.ts";
import { timezoneState, timezoneStep } from "../../src/timezone.vibe";
import { assistantStoreDriver } from "./_assistant-harness.ts";

export const driver: Driver<OwnerTimezone> & AsyncDisposable = assistantStoreDriver(timezoneStep, timezoneState);
export const options: Options<OwnerTimezone> = { keys: ["tz-a", "tz-b"] };
