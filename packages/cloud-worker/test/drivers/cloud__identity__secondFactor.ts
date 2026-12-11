// spec/cloud/identity/secondFactor.md, "Story: Set up and change my second factor"; spec/cloud/identity/secondFactor.md, "Story: Finish sign-in with my second factor"; spec/cloud/identity/secondFactor.md, "Story: Confirm it is me before a sensitive change"
import type { Driver, Options } from "../../gen/cloud__identity__secondFactor.conformance.ts";
import type { Event } from "../../gen/cloud__identity__secondFactor.ts";
import { storedFactorRows } from "../../src/identity/second-factor.vibe";
import { stepRow } from "../../src/store/rows.vibe";
import { createIdentityRowDriver } from "./_cloud-driver-harness.ts";

const built = createIdentityRowDriver({
  label: "factors",
  rows: storedFactorRows,
  rowKey: (key, cloud) => cloud.person(key),
  step: (tx, key, event: Event, cloud) => stepRow(tx, storedFactorRows, cloud.person(key), event, () => ({})),
  output: (value) => value.out.out,
  reset: (cloud, keys) => cloud.resetPeople(keys),
});

export const driver: Driver & AsyncDisposable = built.driver;
export const options: Options = built.options;
