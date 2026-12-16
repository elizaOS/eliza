// spec/cloud/identity/sessions.md, "Story: Stay signed in"; spec/cloud/identity/sessions.md, "Story: Sign out here, or end my other sessions"; spec/cloud/identity/sessions.md, "Story: Confirm it is me before a sensitive change"; spec/cloud/identity/sessions.md, "Story: Keep a tablet signed in to mail and calendar"
import type { Driver, Options } from "../../gen/cloud__identity__sessions.conformance.ts";
import type { Event } from "../../gen/cloud__identity__sessions.ts";
import { familyRows, stepFamily } from "../../src/identity/sessions.vibe";
import { createIdentityRowDriver } from "./_cloud-driver-harness.ts";

const family = (key: string) => `family-${key}`;

const built = createIdentityRowDriver({
  label: "family",
  rows: familyRows,
  rowKey: (key) => family(key),
  step: (tx, key, event: Event, cloud) => stepFamily(tx, family(key), event, 0, (next) => ({
    user_id: cloud.person(key),
    access_digest: `${key}-access`,
    refresh_digest: `${key}-refresh`,
    ...(next.kind.tag === "DeviceLease" ? { kind: "device_lease", grant_key: next.kind.grantKey } : {}),
  })),
  output: (value) => value.out,
  reset: (cloud, keys) => cloud.resetPeople(keys),
});

export const driver: Driver & AsyncDisposable = built.driver;
export const options: Options = built.options;
