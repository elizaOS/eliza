// spec/cloud/identity/signInMethods.md, "Story: Review, link and remove my sign-in methods"
import type { Driver, Options } from "../../gen/cloud__identity__signInMethods.conformance.ts";
import type { Event } from "../../gen/cloud__identity__signInMethods.ts";
import { reviewRows } from "../../src/identity/methods.vibe";
import { stepRow } from "../../src/store/rows.vibe";
import { createIdentityRowDriver } from "./_cloud-driver-harness.ts";

const built = createIdentityRowDriver({
  label: "review",
  rows: reviewRows,
  rowKey: (key, cloud) => cloud.person(key),
  step: (tx, key, event: Event, cloud) => stepRow(tx, reviewRows, cloud.person(key), event, () => ({ updated_at: event.now })),
  output: (value) => value.out.out,
  reset: (cloud, keys) => cloud.resetPeople(keys),
});

export const driver: Driver & AsyncDisposable = built.driver;
export const options: Options = built.options;
