// spec/cloud/services/google/calendar.md, "Story: Change an event only at the revision I read"
import type { Driver, Options } from "../../gen/cloud__services__google__calendar.conformance.ts";
import { readCalendarWriteState, stepCalendarWriteState } from "../../src/services/google/calendar.vibe";
import { createGoogleWriteDriver, defaultDriverKeys } from "./_cloud-driver-harness.ts";

export const driver: Driver & AsyncDisposable = createGoogleWriteDriver({
  label: "calendar write",
  step: stepCalendarWriteState,
  read: readCalendarWriteState,
  idleNow: (value) => value.op === "NoWrite" ? value.receipt.session.now : undefined,
});

export const options: Options = { keys: [...defaultDriverKeys] };
