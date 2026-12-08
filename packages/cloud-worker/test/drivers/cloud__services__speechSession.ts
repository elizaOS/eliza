// spec/cloud/services/speechSession.md, "Story: Start speech only from a consent I gave"; spec/cloud/services/speechSession.md, "Story: Keep a live session funded and close it with receipts"
import type { Driver, Options } from "../../gen/cloud__services__speechSession.conformance.ts";
import type { Event, Session } from "../../gen/cloud__services__speechSession.ts";
import { readSpeechSessionLifecycle, stepSpeechSessionLifecycle } from "../../src/services/speech-session.vibe";
import { ledger, within } from "../support/ledger.ts";

const cloud = ledger();
const keys = ["a", "b"];
const organizations = ["org-a1", "org-a2"];

async function dispatch(key: string, event: Event) {
  const done = await cloud.run(within((tx) => stepSpeechSessionLifecycle(tx, key, event)));
  if (done.kind === "done") return "accepted" as const;
  if (done.tag === "Rejected") return "refused" as const;
  throw new Error(`speech session step failed with ${done.tag}`, { cause: done.error });
}

async function observe(key: string): Promise<Session> {
  const done = await cloud.run(within((tx) => readSpeechSessionLifecycle(tx, key)));
  if (done.kind === "failed") throw new Error(`reading speech session failed with ${done.tag}`, { cause: done.error });
  return done.value;
}

export const driver: Driver & AsyncDisposable = {
  reset: async () => {
    await cloud.reset(organizations);
    await cloud.sql("DELETE FROM speech_usage_days");
  },
  dispatch,
  observe,
  [Symbol.asyncDispose]: () => cloud.dispose(),
};

export const options: Options = { keys };
