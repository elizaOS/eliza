// spec/cloud/identity/codeChallenges.md, "Story: Sign in with a code sent to my email or phone"; spec/cloud/identity/codeChallenges.md, "Story: Stop guessing at my code"
import type { Driver, Options } from "../../gen/cloud__identity__codeChallenges.conformance.ts";
import type { Challenge, Event } from "../../gen/cloud__identity__codeChallenges.ts";
import { challengeRows } from "../../src/identity/code-challenges.vibe";
import { stepRow } from "../../src/store/rows.vibe";
import { createIdentityRowDriver } from "./_cloud-driver-harness.ts";

const challenge = (key: string) => `challenge-${key}`;

function columns(key: string) {
  return (state: Challenge) => ({
    method: state.method === "PhoneSignIn" ? "sms" : "email",
    purpose_key: state.purpose.tag === "SignInCode" ? "sign-in" : `link:${state.purpose.userId}`,
    user_id: state.purpose.tag === "SignInCode" ? null : state.purpose.userId,
    client_id: state.clientId,
    destination_digest: `destination-${key}`,
    code_digest: `code-${key}`,
    code_challenge: `challenge-${key}`,
    phase: state.phase.tag.toLowerCase(),
    sent_at: state.sentAt,
    expires_at: state.expiresAt,
  });
}

const built = createIdentityRowDriver({
  label: "challenge",
  rows: challengeRows,
  rowKey: (key) => challenge(key),
  step: (tx, key, event: Event) => stepRow(tx, challengeRows, challenge(key), { event, now: 0 }, columns(key)),
  output: (value) => value.out.out,
  reset: async (cloud) => {
    await cloud.reset([]);
    await cloud.sql("TRUNCATE code_challenges");
  },
});

export const driver: Driver & AsyncDisposable = built.driver;
export const options: Options = built.options;
