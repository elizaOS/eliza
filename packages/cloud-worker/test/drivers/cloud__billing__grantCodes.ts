// spec/cloud/billing/grantCodes.md, "Story: Redeem a membership code once"; spec/cloud/billing/grantCodes.md, "Story: Stop a code or a grant"
import { Deployment, deploymentLayer, parseProfile } from "@elizaos/cloud";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import type { Driver, Options } from "../../gen/cloud__billing__grantCodes.conformance.ts";
import type { Code, CodeEffect, Event, RedeemAnswer } from "../../gen/cloud__billing__grantCodes.ts";
import { codeKey, codes, disableGrantCodes, mintGrantCodes, redeemIn, revokeGrants } from "../../src/billing/grant-codes.vibe";
import { parsePlanKey } from "../../src/billing/plans.vibe";
import { reconcileSubscription } from "../../src/billing/subscriptions.vibe";
import { Refused } from "../../src/http/refusal.vibe";
import type { Store, Tx } from "../../src/store/connection.vibe";
import { loadRow } from "../../src/store/rows.vibe";
import { ledger, within, type Settled } from "../support/ledger.ts";
import { secrets, testProfile } from "../support/profile.ts";

const cloud = ledger();
const environment = "staging";
const unmintedCode = "0123456789ABCDEF";
let deployment: Promise<Layer.Layer<Deployment>> | undefined;
let mintedText: string | undefined;
let mintedKey: string | undefined;
let lastAnswer: RedeemAnswer = { tag: "NoAnswer" };
const grantRows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  id: Schema.String, plan_key: Schema.String, starts: Schema.Number, ends: Schema.NullOr(Schema.Number),
  revoked: Schema.Boolean, open_month: Schema.Boolean, paid_subscription: Schema.Boolean,
})));
let priorGrants = new Map<string, boolean>();
const realToSpecGrant = new Map<string, string>();
const usedSpecGrants = new Set<string>();

async function run<A, E>(program: Effect.Effect<A, E, Store | Deployment>): Promise<Settled<A>> {
  deployment ??= Effect.runPromise(Effect.map(parseProfile(testProfile("http://127.0.0.1:9")), (profile) =>
    deploymentLayer(profile, environment).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ ...secrets }))))));
  return cloud.run(Effect.provide(program, await deployment));
}

const deployed = <A, E>(body: (tx: Tx) => Effect.Effect<A, E, Deployment>) => Effect.gen(function* () {
  const settings = yield* Deployment;
  return yield* within((tx) => Effect.provideService(body(tx), Deployment, settings));
});

const must = <A>(what: string, done: Settled<A>): A => {
  if (done.kind === "failed") throw new Error(`${what} failed with ${done.tag}`, { cause: done.error });
  return done.value;
};

async function loadCurrent(): Promise<Code> {
  if (mintedKey === undefined) return codes.initial;
  const loaded = must("reading grant code", await cloud.run(within((tx) => loadRow(tx, codes, mintedKey!, false))));
  return loaded.state;
}

async function prepareRedeem(event: Extract<Event, { type: "redeem" }>, current: Code): Promise<string> {
  const userId = `user-${event.organizationId}`;
  await cloud.sql("INSERT INTO organizations (id, name, created_at) VALUES ($1, $1, 0) ON CONFLICT (id) DO NOTHING", [event.organizationId]);
  await cloud.sql(
    "INSERT INTO accounts (key, state, revision, organization_id, status, created_at, updated_at) VALUES ($1, '{}'::jsonb, 1, $2, $3, 0, 0) ON CONFLICT (key) DO UPDATE SET status = EXCLUDED.status",
    [userId, event.organizationId, event.accountActive ? "active" : "deleting"],
  );
  await cloud.sql("DELETE FROM grants WHERE id LIKE 'other-%'");
  const heldByThisCode = current.grants.some((grant) => grant.organizationId === event.organizationId);
  if (!heldByThisCode) {
    if (event.keyUsedForAnotherCode && event.familyHeld && current.family !== "") {
      await cloud.sql(
        "INSERT INTO grants (id, organization_id, family, plan_key, effective_from, effective_until, created_at, code_key, idempotency_key) VALUES ($1, $2, $3, 'plus_monthly', 0, NULL, 0, NULL, $4)",
        [`other-both-${event.organizationId}`, event.organizationId, current.family, event.idempotencyKey],
      );
    } else {
      if (event.keyUsedForAnotherCode) {
        await cloud.sql(
          "INSERT INTO grants (id, organization_id, family, plan_key, effective_from, effective_until, created_at, code_key, idempotency_key) VALUES ($1, $2, 'other-family', 'plus_monthly', 0, NULL, 0, NULL, $3)",
          [`other-key-${event.organizationId}`, event.organizationId, event.idempotencyKey],
        );
      }
      if (event.familyHeld && current.family !== "") {
        await cloud.sql(
          "INSERT INTO grants (id, organization_id, family, plan_key, effective_from, effective_until, created_at, code_key, idempotency_key) VALUES ($1, $2, $3, 'plus_monthly', 0, NULL, 0, NULL, 'other-idempotency-key')",
          [`other-family-${event.organizationId}`, event.organizationId, current.family],
        );
      }
    }
  }
  await cloud.sql("DELETE FROM subscriptions WHERE key = $1", [event.organizationId]);
  if (event.paidPlanOpen) {
    must("seeding paid subscription", await cloud.run(within((tx) => reconcileSubscription(tx, event.organizationId, {
      customerId: `cus-${event.organizationId}`, subscriptionId: `sub-${event.organizationId}`, plan: "plus_monthly", status: "active",
      startsAt: 0, endsAt: 86_400_000, cancelAtPeriodEnd: false, latestInvoice: "PeriodInvoiceOpen",
    }, 0, { kind: "Checkout", checkoutId: `chk-${event.organizationId}` }))));
  }
  return userId;
}

async function savedGrants() {
  if (mintedKey === undefined) return [];
  return grantRows(await cloud.sql(`
    SELECT g.id, g.plan_key, g.effective_from::double precision AS starts, g.effective_until::double precision AS ends, g.revoked,
      EXISTS (SELECT 1 FROM allowance_periods p WHERE p.organization_id = g.organization_id
        AND starts_with(p.key, 'grant/' || g.id || '/') AND p.status = 'open') AS open_month,
      EXISTS (SELECT 1 FROM subscriptions s WHERE s.key = g.organization_id AND s.status = 'active') AS paid_subscription
    FROM grants g WHERE g.code_key = $1 ORDER BY g.id`, [mintedKey]));
}

async function observedOutput(): Promise<ReadonlyArray<CodeEffect>> {
  const changes: CodeEffect[] = [];
  for (const row of await savedGrants()) {
    const previous = priorGrants.get(row.id);
    const grantId = realToSpecGrant.get(row.id) ?? row.id;
    if (previous === undefined) {
      const planKey = parsePlanKey(row.plan_key);
      if (planKey === undefined || row.revoked || row.open_month === row.paid_subscription) {
        throw new Error("The issued grant and its first allowance month disagree");
      }
      changes.push({ tag: "OpenGrantMonths", grantId, planKey, startsAt: row.starts,
        ends: row.ends === null ? { tag: "NeverEnds" } : { tag: "EndsAt", endsAtMs: row.ends } });
    } else if (!previous && row.revoked) {
      if (row.open_month) throw new Error("A revoked grant still has open allowance months");
      changes.push({ tag: "RetireGrantMonths", grantId });
    }
  }
  return changes;
}

async function dispatch(_key: string, event: Event): Promise<"accepted" | "refused"> {
  priorGrants = new Map((await savedGrants()).map((grant) => [grant.id, grant.revoked]));
  switch (event.type) {
    case "mint": {
      if (mintedText !== undefined) return "refused";
      const done = await run(deployed((tx) => mintGrantCodes(tx, {
        count: 1,
        family: event.family,
        planKey: event.planKey,
        term: event.term,
        requiresNoPaidPlan: event.requiresNoPaidPlan,
        maxRedemptions: event.maxRedemptions,
        expiresAt: event.expiry.tag === "ExpiresAt" ? event.expiry.at : undefined,
      }, 0)));
      if (done.kind === "failed" && done.tag === "InvalidGrantCodeRequest") return "refused";
      const [text] = must("minting grant code", done);
      if (text === undefined) throw new Error("mintGrantCodes returned no code");
      mintedText = text;
      mintedKey = must("hashing grant code", await run(codeKey(text)));
      return "accepted";
    }
    case "disable": {
      if (mintedText === undefined) return "refused";
      const disabled = must("disabling grant code", await run(deployed((tx) => disableGrantCodes(tx, { kind: "codes", codes: [mintedText!] }))));
      return disabled > 0 ? "accepted" : "refused";
    }
    case "revokeGrant": {
      const current = await loadCurrent();
      const target = current.grants.find((grant) => grant.organizationId === event.organizationId && grant.standing.tag === "InForce");
      if (target === undefined) return "refused";
      cloud.at(event.now);
      const done = await run(deployed((tx) => revokeGrants(tx, { kind: "grants", grantIds: [target.grantId] }, "conformance")));
      if (done.kind === "failed" && done.tag === "InvalidGrantCodeRequest") return "refused";
      const revoked = must("revoking grant", done);
      if (revoked === 0) return "refused";
      return "accepted";
    }
    case "redeem": {
      if (event.organizationId === "" || event.idempotencyKey === "" || event.grantId === "" || event.now < 0 || usedSpecGrants.has(event.grantId)) {
        return "refused";
      }
      const current = await loadCurrent();
      const userId = await prepareRedeem(event, current);
      const key = mintedKey ?? must("hashing unminted code", await run(codeKey(unmintedCode)));
      cloud.at(event.now);
      const done = await run(deployed((tx) => redeemIn(tx, { userId, organizationId: event.organizationId }, key, event.idempotencyKey, { kind: "bearer" })));
      if (done.kind === "failed") {
        if (done.error instanceof Refused) {
          lastAnswer = { tag: "RedeemRefused", refusal: done.error.refusal };
          return "accepted";
        }
        if (done.tag === "Rejected") return "refused";
        throw new Error(`redeeming grant code failed with ${done.tag}`, { cause: done.error });
      }
      const answer = done.value;
      if (!answer.replayed) {
        realToSpecGrant.set(answer.grant.id, event.grantId);
        usedSpecGrants.add(event.grantId);
      }
      const specGrantId = realToSpecGrant.get(answer.grant.id) ?? event.grantId;
      lastAnswer = { tag: "Answered", organizationId: event.organizationId, grantId: specGrantId, replayed: answer.replayed };
      return "accepted";
    }
    default: {
      const unknown: never = event;
      throw new Error(`not a grant code event: ${JSON.stringify(unknown)}`);
    }
  }
}

async function observe(): Promise<Code> {
  const current = await loadCurrent();
  return {
    ...current,
    grants: current.grants.map((grant) => ({ ...grant, grantId: realToSpecGrant.get(grant.grantId) ?? grant.grantId })),
    last: lastAnswer,
  };
}

export const driver: Driver & AsyncDisposable = {
  reset: async () => {
    mintedText = undefined;
    mintedKey = undefined;
    lastAnswer = { tag: "NoAnswer" };
    priorGrants.clear();
    realToSpecGrant.clear();
    usedSpecGrants.clear();
    await cloud.reset(["org1", "org2"]);
    await cloud.sql("TRUNCATE grant_codes CASCADE");
  },
  dispatch,
  observe,
  observeOutput: observedOutput,
  [Symbol.asyncDispose]: () => cloud.dispose(),
};

export const options: Options = { keys: ["a"] };
