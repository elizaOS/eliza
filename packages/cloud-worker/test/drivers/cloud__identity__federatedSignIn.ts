// spec/cloud/identity/federatedSignIn.md, "Story: Sign in with Google in the browser"; spec/cloud/identity/federatedSignIn.md, "Story: Sign in with the device's Google account"
import type { Driver, Options } from "../../gen/cloud__identity__federatedSignIn.conformance.ts";
import type { Event, GoogleAttempt } from "../../gen/cloud__identity__federatedSignIn.ts";
import { attemptRows } from "../../src/identity/federated.vibe";
import { stepRow } from "../../src/store/rows.vibe";
import { createIdentityRowDriver } from "./_cloud-driver-harness.ts";

const attempt = (key: string) => `attempt-${key}`;

function columns(state: GoogleAttempt) {
  const { code, native } = state;
  return {
    route: native.tag === "ChallengeOpen" ? "native" : "browser",
    client_id: "com.example.one",
    pending: code.tag === "CodeIssued" || native.tag === "ChallengeOpen",
    expires_at: code.tag === "CodeIssued" ? code.redeemBy : native.tag === "ChallengeOpen" ? native.openUntil : state.stateExpiresAt,
    updated_at: state.now,
  };
}

const built = createIdentityRowDriver({
  label: "attempt",
  rows: attemptRows,
  rowKey: (key) => attempt(key),
  step: (tx, key, event: Event) => stepRow(tx, attemptRows, attempt(key), { event, now: 0 }, columns),
  output: (value) => value.out.out,
  reset: async (cloud) => {
    await cloud.reset([]);
    await cloud.sql("TRUNCATE oauth_attempts");
  },
});

export const driver: Driver & AsyncDisposable = built.driver;
export const options: Options = built.options;
