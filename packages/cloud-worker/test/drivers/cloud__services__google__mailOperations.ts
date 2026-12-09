// spec/cloud/services/google/mailOperations.md, "Story: Change or send from my mailbox once, as I reviewed it"
import type { Driver, Options } from "../../gen/cloud__services__google__mailOperations.conformance.ts";
import { readMailOperationState, stepMailOperationState } from "../../src/services/google/mail-operations.vibe";
import { createGoogleWriteDriver, defaultDriverKeys } from "./_cloud-driver-harness.ts";

export const driver: Driver & AsyncDisposable = createGoogleWriteDriver({
  label: "mail operation",
  step: stepMailOperationState,
  read: readMailOperationState,
  idleNow: (value) => value.slot.tag === "NoKind" ? value.receipt.session.now : undefined,
});

export const options: Options = { keys: [...defaultDriverKeys] };
