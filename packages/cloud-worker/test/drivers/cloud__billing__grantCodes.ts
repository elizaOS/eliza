// spec/cloud/billing/grantCodes.md, "Story: Redeem a membership code once"; spec/cloud/billing/grantCodes.md, "Story: Stop a code or a grant"
import type { Driver, Options } from "../../gen/cloud__billing__grantCodes.conformance.ts";
import type { Code, Event, RedeemAnswer } from "../../gen/cloud__billing__grantCodes.ts";
import { grantCodeRows, stepGrantCode } from "../../src/billing/grant-codes.vibe";
import { loadRow } from "../../src/store/rows.vibe";
import { ledger, within } from "../support/ledger.ts";

const cloud = ledger();
const keys = ["a"];
const organizations = ["org1", "org2"];
const lastAnswer = new Map<string, RedeemAnswer>();

async function dispatch(key: string, event: Event) {
  const now = event.type === "redeem" || event.type === "revokeGrant" ? event.now : 0;
  const done = await cloud.run(within((tx) => stepGrantCode(tx, key, event, now)));
  if (done.kind === "done") {
    if (event.type === "redeem") lastAnswer.set(key, done.value.state.last);
    return "accepted" as const;
  }
  if (done.tag === "Rejected") return "refused" as const;
  throw new Error(`grant code step failed with ${done.tag}`, { cause: done.error });
}

async function observe(key: string): Promise<Code> {
  const done = await cloud.run(within((tx) => loadRow(tx, grantCodeRows, key, false)));
  if (done.kind === "failed") throw new Error(`reading grant code failed with ${done.tag}`, { cause: done.error });
  const rows = await cloud.sql("SELECT id, organization_id, revoked FROM grants WHERE code_key = $1", [key]);
  if (rows.length !== done.value.state.grants.length) {
    throw new Error(`grants projection count ${rows.length} disagrees with code state ${done.value.state.grants.length}`);
  }
  const last = lastAnswer.get(key);
  return last === undefined ? done.value.state : { ...done.value.state, last };
}

export const driver: Driver & AsyncDisposable = {
  reset: async () => {
    lastAnswer.clear();
    await cloud.reset(organizations);
    await cloud.sql("DELETE FROM grant_codes");
  },
  dispatch,
  observe,
  [Symbol.asyncDispose]: () => cloud.dispose(),
};

export const options: Options = { keys };
