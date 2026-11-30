/**
 * Exercises paired app allowance and developer cash funding with real repositories and PostgreSQL sessions.
 * Set APP_FUNDING_TEST_POSTGRES_URL to run the same contract in an isolated PostgreSQL schema.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { Client } from "pg";
import {
  installBillingCommandEvidenceTestColumns,
  installSubscriptionGrantTestSchema,
} from "../../testing";

const postgresUrl = process.env.APP_FUNDING_TEST_POSTGRES_URL;
const schema = `app_funding_${randomUUID().replaceAll("-", "_")}`;
let postgres: Client | null = null;
const repositoryUrl = postgresUrl ? new URL(postgresUrl) : null;
if (repositoryUrl) repositoryUrl.searchParams.set("options", `-c search_path=${schema},public`);
process.env.DATABASE_URL = repositoryUrl?.toString() ?? "pglite://memory";
process.env.TEST_DATABASE_URL = process.env.DATABASE_URL;
process.env.LOCAL_PG_POOL_MAX = "4";
process.env.NODE_ENV ||= "test";
setDefaultTimeout(120_000);
let client: {
  exec(statement: string): Promise<unknown>;
  query(statement: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
};
let close: typeof import("../../db/client").closeDatabaseConnectionsForTests;
let repository: import("../../db/repositories/app-subscription-authority").AppSubscriptionAuthorityRepository;
const org = randomUUID();
const user = randomUUID();
const merchant = randomUUID();
const appA = randomUUID();
const appB = randomUUID();
const planA = randomUUID();
const planB = randomUUID();
const digest = "a".repeat(64);

beforeAll(async () => {
  const module = await import("../../db/client");
  if (postgresUrl) {
    const connection = new Client({ connectionString: postgresUrl });
    await connection.connect();
    await connection.query(`CREATE SCHEMA ${schema}`);
    await connection.query(`SET search_path TO ${schema},public`);
    postgres = connection;
    client = {
      exec: (statement) => connection.query(statement),
      query: (statement, params) => connection.query(statement, params),
    };
  } else client = module.getPgliteClientForTests();
  close = module.closeDatabaseConnectionsForTests;
  repository = (await import("../../db/repositories/app-subscription-authority"))
    .appSubscriptionAuthorityRepository;
  await client.exec(`
    CREATE TABLE IF NOT EXISTS webhook_events(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),event_id text NOT NULL UNIQUE,provider text NOT NULL,event_type text,payload_hash text NOT NULL,source_ip text,processed_at timestamp NOT NULL DEFAULT now(),event_timestamp timestamp);
    CREATE TABLE organizations(id uuid PRIMARY KEY,is_active boolean NOT NULL DEFAULT true,account_lifecycle_state text NOT NULL DEFAULT 'active',paid_work_fenced_at timestamptz,stripe_customer_id text,credit_balance numeric(16,6) NOT NULL DEFAULT 42,balance_revision bigint NOT NULL DEFAULT 0,settings jsonb NOT NULL DEFAULT '{}',updated_at timestamp NOT NULL DEFAULT now());
    CREATE TABLE users(id uuid PRIMARY KEY,is_active boolean NOT NULL DEFAULT true,deleted_at timestamptz,email_verified boolean NOT NULL DEFAULT true,organization_id uuid REFERENCES organizations(id),email text,name text,is_anonymous boolean NOT NULL DEFAULT false,expires_at timestamptz,account_lifecycle_state text NOT NULL DEFAULT 'active',auth_fenced_at timestamptz);
    CREATE TABLE apps(id uuid PRIMARY KEY,organization_id uuid NOT NULL REFERENCES organizations(id),is_active boolean NOT NULL DEFAULT true,is_approved boolean NOT NULL DEFAULT true,review_status text NOT NULL DEFAULT 'approved',name text NOT NULL DEFAULT 'Funding test app');
    CREATE TABLE credit_transactions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES organizations(id),user_id uuid REFERENCES users(id),amount numeric(16,6) NOT NULL,type text NOT NULL,description text,metadata jsonb NOT NULL DEFAULT '{}',stripe_payment_intent_id text UNIQUE,created_at timestamp NOT NULL DEFAULT now(),settled_at timestamp,CONSTRAINT credit_transactions_id_org_idx UNIQUE(id,organization_id));
    CREATE TABLE app_users(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),app_id uuid REFERENCES apps(id),user_id uuid REFERENCES users(id));
    CREATE TABLE provider_admissions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES organizations(id),operation_kind text NOT NULL,operation_id uuid NOT NULL,admitted_at timestamptz NOT NULL,released_at timestamptz,UNIQUE(operation_kind,operation_id));
    INSERT INTO organizations(id,stripe_customer_id) VALUES ('${org}','cus_infrastructure');
    INSERT INTO users(id) VALUES ('${user}');
    INSERT INTO apps(id,organization_id) VALUES ('${appA}','${org}'),('${appB}','${org}');
  `);
  for (const tag of [
    "0373_subscription_authority",
    "0397_subscription_checkout_contract",
    "0383_subscription_cancellation_result",
    "0384_subscription_cancellation_undo",
    "0438_app_billing_applied_revision",
    "0374_subscription_funding_transaction_uniqueness",
    "0379_subscription_account_authority",
    "0400_app_billing_catalog",
    "0401_app_billing_scope_records",
    "0402_app_billing_registration_constraints",
    "0403_subscription_app_scope_columns",
    "0404_subscription_app_scope_constraints",
    "0405_subscription_app_scope_guards",
    "0406_subscription_app_source_guards",
    "0407_app_delegations",
    "0427_app_billing_return_destination",
    "0408_app_billing_command_intents",
    "0409_app_billing_command_guards",
    "0410_app_billing_update_quotes",
    "0411_app_billing_merchant_identity",
    "0413_app_billing_notification_endpoints",
    "0508_app_notification_secret_envelope_v2",
    "0414_app_subscription_outbox_delivery",
    "0415_app_billing_webhook_recovery",
    "0555_stripe_delivery_outbox",
    "0564_stripe_legacy_adoption_cursors",
    "0416_app_billing_checkout_expiry",
    "0417_app_billing_membership_authority",
    "0416_app_billing_checkout_expiry",
    "0424_app_billing_administrators",
    "0428_billing_identity_anchors",
    "0429_billing_identity_backfill",
    "0430_billing_identity_references",
    "0511_organization_plan_change_quotes",
    "0512_organization_upgrade_dispatch",
    "0534_subscription_allowance_invoice_authority",
    "0541_app_pilot_redemptions",
    "0542_subscription_grant_codes",
    "0543_app_pilot_allowance",
  ]) {
    const migration = await readFile(
      new URL(`../../db/migrations/${tag}.sql`, import.meta.url),
      "utf8",
    );
    for (const statement of migration.split("--> statement-breakpoint"))
      if (statement.trim()) await client.exec(statement.replaceAll('"public".', ""));
  }
  await installBillingCommandEvidenceTestColumns((statement) => client.exec(statement));
  await installSubscriptionGrantTestSchema((statement) => client.exec(statement));
  const tables = await import("../../db/schemas");
  for (const table of [
    tables.users,
    tables.organizations,
    tables.apiKeys,
    tables.userModerationStatus,
    tables.orgRateLimitOverrides,
    tables.organizationConfig,
    tables.orgStorageQuota,
    tables.organizationPaymentReversalHolds,
  ] as PgTable[]) {
    const config = getTableConfig(table);
    await client.exec(`CREATE TABLE IF NOT EXISTS "${config.name}" (id uuid)`);
    const columns = config.columns.map((column) => {
      const type = "enumValues" in column && column.enumValues ? "text" : column.getSQLType();
      return `ADD COLUMN IF NOT EXISTS "${column.name}" ${type}`;
    });
    await client.exec(`ALTER TABLE "${config.name}" ${columns.join(", ")}`);
  }
  await client.exec(`ALTER TABLE apps ADD COLUMN api_key_id uuid;
    ALTER TABLE users ALTER COLUMN role SET DEFAULT 'member';
    ALTER TABLE users ALTER COLUMN created_at SET DEFAULT now();
    ALTER TABLE organization_subscription_authorities ADD COLUMN IF NOT EXISTS policy_generation bigint NOT NULL DEFAULT 0;`);

  await client.query(
    `INSERT INTO billing_merchants(id,organization_id,provider_account_key,stripe_account_id,livemode,enabled) VALUES ($1,$2,'platform','acct_platform',false,true)`,
    [merchant, org],
  );
  for (const [app, plan] of [
    [appA, planA],
    [appB, planB],
  ])
    await client.query(
      `INSERT INTO app_billing_plan_revisions(id,app_id,merchant_id,product_family_key,plan_key,revision,name,amount_cents,currency,interval,maximum_quantity,trial_allowance_usd,paid_allowance_usd,expired_access,entitlements,stripe_price_id,stripe_product_id,published_at) VALUES ($1,$2,$3,'main','basic',1,'Basic',3000,'usd','month',10,'5.000000','25.000000','read_only','{"features":["inference"],"completionsRpm":60,"embeddingsRpm":60,"standardRpm":60,"strictRpm":10}','price_basic','prod_basic',now())`,
      [plan, app, merchant],
    );
});
afterAll(async () => {
  await close();
  if (postgres) {
    await postgres.query(`DROP SCHEMA ${schema} CASCADE`);
    await postgres.end();
  }
});

async function prepare(
  appId: string,
  planRevisionId: string,
  merchantId: string,
  principal: string,
  key = randomUUID(),
) {
  const account = await repository.createAccount({
    appId,
    externalAccountKey: key,
    displayName: "Test workspace",
    principalUserId: principal,
  });
  const scope = await repository.resolveScope({
    appId,
    billingAccountId: account.id,
    productFamilyKey: "main",
    merchantId,
    actorUserId: principal,
  });
  const command = await repository.prepareCommand({
    scopeId: scope.scopeId,
    actorUserId: principal,
    kind: "checkout",
    payload: {
      version: 1,
      domain: "buyer",
      action: "trial",
      planRevisionId: planRevisionId,
      quantity: 1,
    },
    targetPlanRevisionId: planRevisionId,
    quantity: 1,
    idempotencyKey: `checkout:${key}`,
    requestDigest: digest,
    expectedSubscriptionRevision: null,
  });
  return { account, scope, command };
}

async function projectTrial(
  prepared: Pick<Awaited<ReturnType<typeof prepare>>, "scope" | "command">,
  trial: import("../../db/schemas/app-billing").AppTrialClaim,
  plan: string,
  merchantId: string,
  providerAccountId: string,
  principal: string,
) {
  if (!trial) throw new Error("Trial fixture insertion returned no row");
  const command = await repository.beginCommand({
    scopeId: prepared.scope.scopeId,
    commandId: prepared.command.id,
    actorUserId: principal,
    expectedStateRevision: prepared.command.state_revision,
    expectedExecutionGeneration: prepared.command.execution_generation,
  });
  const suffix = randomUUID().replaceAll("-", "");
  const customerId = `cus_${suffix}`;
  await repository.bindCustomer({
    scopeId: prepared.scope.scopeId,
    commandId: command.id,
    customerId,
  });
  const observation: import("./generic-billing-provider-types").BillingProviderObservation<
    import("./generic-billing-provider-types").BillingProviderSubscription
  > = {
    value: {
      subscriptionId: `sub_${suffix}`,
      customerId,
      itemId: `si_${suffix}`,
      status: "trialing",
      quantity: 1,
      priceId: "price_basic",
      productId: "prod_basic",
      currentPeriodStart: trial.starts_at.getTime() / 1000,
      currentPeriodEnd: trial.ends_at.getTime() / 1000,
      trialStart: trial.starts_at.getTime() / 1000,
      trialEnd: trial.ends_at.getTime() / 1000,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      endedAt: null,
      latestInvoiceId: null,
      pendingUpdate: false,
    },
    digest,
    inputDigest: digest,
    apiVersion: "2024-11-20.acacia",
    merchantId,
    providerAccountId,
    livemode: false,
    observedAt: new Date().toISOString(),
  };
  const input: import("../../db/repositories/app-subscription-finalizer").ApplyAppSubscriptionObservation =
    {
      scopeId: prepared.scope.scopeId,
      planRevisionId: plan,
      expectedSubscriptionRevision: null,
      subscription: observation,
      invoice: null,
      command: {
        id: command.id,
        stateRevision: command.state_revision,
        executionGeneration: command.execution_generation,
        leaseToken: command.lease_token,
      },
      event: null,
    };
  const { appSubscriptionFinalizer } = await import(
    "../../db/repositories/app-subscription-finalizer"
  );
  const projection = await appSubscriptionFinalizer.applyObservation(input);
  return projection;
}

async function fixture(options: { creditBalance?: string; expiresSoon?: boolean } = {}) {
  const developer = randomUUID();
  const principal = randomUUID();
  const buyerOrg = randomUUID();
  const merchantId = randomUUID();
  const providerAccountId = `acct_${randomUUID().replaceAll("-", "")}`;
  await client.query("INSERT INTO organizations(id,credit_balance) VALUES ($1,$2),($3,0)", [
    developer,
    options.creditBalance ?? "42.000000",
    buyerOrg,
  ]);
  await client.query("INSERT INTO users(id,organization_id) VALUES ($1,$2)", [principal, buyerOrg]);
  await client.query(
    "INSERT INTO billing_merchants(id,organization_id,provider_account_key,stripe_account_id,livemode,enabled) VALUES ($1,$2,$3,$3,false,true)",
    [merchantId, developer, providerAccountId],
  );
  const app = randomUUID();
  const plan = randomUUID();
  await client.query("INSERT INTO apps(id,organization_id) VALUES ($1,$2)", [app, developer]);
  const { dbWrite } = await import("../../db/helpers");
  const { appBillingPlanRevisions, appSubscriptionTrials } = await import(
    "../../db/schemas/app-billing"
  );
  const original = await repository.getPlan({ appId: appA, planRevisionId: planA });
  await dbWrite
    .insert(appBillingPlanRevisions)
    .values({ ...original, id: plan, app_id: app, merchant_id: merchantId });
  const prepared = await prepare(app, plan, merchantId, principal);
  const trialEnd = new Date(Math.floor((Date.now() + 2500) / 1000) * 1000);
  const trial = options.expiresSoon
    ? (
        await dbWrite
          .insert(appSubscriptionTrials)
          .values({
            app_id: app,
            eligibility_principal_id: principal,
            billing_scope_id: prepared.scope.scopeId,
            livemode: false,
            command_id: prepared.command.id,
            plan_revision_id: plan,
            starts_at: new Date(trialEnd.getTime() - 604800000),
            ends_at: trialEnd,
          })
          .returning()
      )[0]
    : await repository.claimTrial({
        scopeId: prepared.scope.scopeId,
        commandId: prepared.command.id,
        planRevisionId: plan,
      });
  if (!trial) throw new Error("Trial fixture insertion returned no row");
  const projection = await projectTrial(
    prepared,
    trial,
    plan,
    merchantId,
    providerAccountId,
    principal,
  );
  const actor: import("./app-inference-funding").AppInferenceFundingActor = {
    appId: app,
    billingAccountId: prepared.account.id,
    productFamilyKey: "main",
    environment: "test",
    developerOrganizationId: developer,
    actorUserId: principal,
  };
  const request: import("./app-inference-funding").AppInferenceFundingRequest = {
    actor,
    logicalOperationId: `inference:${randomUUID()}`,
    requestDigest: digest,
    estimatedAmountUsd: "2.000000",
  };
  return { request, trial, projection, buyerOrg, developer, scopeId: prepared.scope.scopeId };
}

async function balances(developer: string, scopeId: string) {
  const { rows } = await client.query(
    `SELECT o.credit_balance::text cash,p.available_amount::text available,p.reserved_amount::text reserved,p.settled_amount::text settled,p.expired_amount::text expired FROM organizations o JOIN subscription_allowance_periods p ON p.organization_id=o.id WHERE o.id=$1 AND p.billing_scope_id=$2 ORDER BY p.period_start`,
    [developer, scopeId],
  );
  return rows[0];
}
async function service() {
  return (await import("./app-inference-funding")).appInferenceFundingService;
}

describe("paired app inference funding", () => {
  test("free buyer consumes app allowance while developer pays actual infrastructure exactly once", async () => {
    const f = await fixture();
    const funding = await service();
    const reservations = await Promise.all([
      funding.reserve(f.request),
      funding.reserve(f.request),
    ]);
    expect(reservations.filter((r) => r.dispatchGranted)).toHaveLength(1);
    expect(reservations[0]?.allowanceReservationId).toBe(reservations[1]?.allowanceReservationId);
    await funding.assertDispatchCurrent(f.request);
    expect(await balances(f.developer, f.scopeId)).toMatchObject({
      cash: "40.000000",
      available: "3.000000",
      reserved: "2.000000",
    });
    const result = await funding.settle({ ...f.request, actualAmountUsd: "1.250000" });
    expect(result).toMatchObject({
      status: "finalized",
      replayed: false,
      collectedAmountUsd: "1.250000",
    });
    expect(await funding.settle({ ...f.request, actualAmountUsd: "1.250000" })).toMatchObject({
      replayed: true,
    });
    expect(await balances(f.developer, f.scopeId)).toMatchObject({
      cash: "40.750000",
      available: "3.750000",
      reserved: "0.000000",
      settled: "1.250000",
    });
    expect(
      (
        await client.query("SELECT credit_balance::text FROM organizations WHERE id=$1", [
          f.buyerOrg,
        ])
      ).rows,
    ).toEqual([{ credit_balance: "0.000000" }]);
    expect(
      (
        await client.query("SELECT id FROM billing_subscriptions WHERE organization_id=$1", [
          f.buyerOrg,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (
        await client.query("SELECT id FROM credit_transactions WHERE organization_id=$1", [
          f.buyerOrg,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (
        await client.query(
          "SELECT type,count(*)::int n FROM credit_transactions WHERE organization_id=$1 GROUP BY type ORDER BY type",
          [f.developer],
        )
      ).rows,
    ).toEqual([
      { type: "debit", n: 1 },
      { type: "refund", n: 1 },
    ]);
    await expect(funding.release(f.request)).rejects.toMatchObject({
      code: "APP_INFERENCE_REPLAY_CONFLICT",
    });
    await expect(funding.assertDispatchCurrent(f.request)).rejects.toMatchObject({
      code: "APP_INFERENCE_DISPATCH_EXPIRED",
    });
  });
  test("known provider failure releases both balances once and never grants a retry dispatch", async () => {
    const f = await fixture();
    const funding = await service();
    await funding.reserve(f.request);
    const outcomes = await Promise.all([funding.release(f.request), funding.release(f.request)]);
    expect(outcomes.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await balances(f.developer, f.scopeId)).toMatchObject({
      cash: "42.000000",
      available: "5.000000",
      reserved: "0.000000",
      settled: "0.000000",
    });
    expect(await funding.reserve(f.request)).toMatchObject({
      status: "canceled",
      dispatchGranted: false,
    });
    expect(
      (
        await client.query(
          "SELECT id FROM provider_admissions WHERE organization_id=$1 AND released_at IS NULL",
          [f.developer],
        )
      ).rows,
    ).toEqual([]);
  });
  test("insufficient buyer allowance cannot fall back to developer money; insufficient infrastructure rolls everything back", async () => {
    const a = await fixture();
    const funding = await service();
    await expect(
      funding.reserve({ ...a.request, estimatedAmountUsd: "6.000000" }),
    ).rejects.toMatchObject({ code: "APP_INFERENCE_ALLOWANCE_INSUFFICIENT" });
    expect(await balances(a.developer, a.scopeId)).toMatchObject({
      cash: "42.000000",
      available: "5.000000",
      reserved: "0.000000",
    });
    const b = await fixture({ creditBalance: "1.000000" });
    await expect(funding.reserve(b.request)).rejects.toMatchObject({
      code: "APP_INFERENCE_INFRASTRUCTURE_INSUFFICIENT",
    });
    expect(await balances(b.developer, b.scopeId)).toMatchObject({
      cash: "1.000000",
      available: "5.000000",
      reserved: "0.000000",
    });
    expect(
      (
        await client.query("SELECT id FROM billing_funding_reservations WHERE organization_id=$1", [
          b.developer,
        ])
      ).rows,
    ).toEqual([]);
  });
  test("database failure after the debit atomically rolls back both ledgers and permits one safe new attempt", async () => {
    const f = await fixture();
    const funding = await service();
    await client.exec(
      `CREATE FUNCTION reject_app_admission() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.organization_id='${f.developer}'::uuid THEN RAISE EXCEPTION 'injected admission failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER reject_app_admission BEFORE INSERT ON provider_admissions FOR EACH ROW EXECUTE FUNCTION reject_app_admission();`,
    );
    try {
      await expect(funding.reserve(f.request)).rejects.toThrow();
    } finally {
      await client.exec(
        "DROP TRIGGER reject_app_admission ON provider_admissions; DROP FUNCTION reject_app_admission()",
      );
    }
    expect(await balances(f.developer, f.scopeId)).toMatchObject({
      cash: "42.000000",
      available: "5.000000",
      reserved: "0.000000",
    });
    expect(
      (
        await client.query("SELECT id FROM credit_transactions WHERE organization_id=$1", [
          f.developer,
        ])
      ).rows,
    ).toEqual([]);
    expect(await funding.reserve(f.request)).toMatchObject({ dispatchGranted: true });
    await funding.release(f.request);
  });
  test("two merchants and apps with the same operation key remain isolated and test entitlement cannot authorize live use", async () => {
    const a = await fixture();
    const b = await fixture();
    const funding = await service();
    const second = { ...b.request, logicalOperationId: a.request.logicalOperationId };
    await Promise.all([funding.reserve(a.request), funding.reserve(second)]);
    await funding.settle({ ...a.request, actualAmountUsd: "1.000000" });
    expect(await balances(b.developer, b.scopeId)).toMatchObject({
      cash: "40.000000",
      available: "3.000000",
      reserved: "2.000000",
      settled: "0.000000",
    });
    await expect(
      funding.reserve({ ...a.request, actor: { ...a.request.actor, environment: "live" } }),
    ).rejects.toMatchObject({ code: "APP_INFERENCE_SCOPE" });
    await expect(
      funding.reserve({
        ...b.request,
        actor: { ...b.request.actor, developerOrganizationId: a.developer },
      }),
    ).rejects.toMatchObject({ code: "APP_INFERENCE_SCOPE" });
    await expect(
      funding.reserve({
        ...a.request,
        actor: { ...a.request.actor, billingAccountId: b.request.actor.billingAccountId },
      }),
    ).rejects.toMatchObject({ code: "APP_INFERENCE_SCOPE" });
    await funding.release(second);
  });
  test("changed payload replay and revoked membership cannot reuse a pending operation", async () => {
    const f = await fixture();
    const funding = await service();
    await funding.reserve(f.request);
    await expect(
      funding.reserve({ ...f.request, requestDigest: "b".repeat(64) }),
    ).rejects.toMatchObject({ code: "APP_INFERENCE_REPLAY_CONFLICT" });
    await client.query(
      "UPDATE app_billing_members SET revoked_at=now() WHERE billing_account_id=$1",
      [f.request.actor.billingAccountId],
    );
    await expect(funding.assertDispatchCurrent(f.request)).rejects.toMatchObject({
      code: "APP_INFERENCE_MEMBERSHIP",
    });
    await expect(funding.reserve(f.request)).rejects.toMatchObject({
      code: "APP_INFERENCE_MEMBERSHIP",
    });
    await funding.release(f.request);
    expect(await balances(f.developer, f.scopeId)).toMatchObject({
      cash: "42.000000",
      reserved: "0.000000",
    });
  });
  test("trial expiry bounds dispatch and late release cannot revive expired allowance", async () => {
    const f = await fixture({ expiresSoon: true });
    const funding = await service();
    const reserved = await funding.reserve(f.request);
    expect(reserved.validUntil.getTime()).toBe(f.trial.ends_at.getTime());
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, f.trial.ends_at.getTime() - Date.now() + 50)),
    );
    await expect(funding.assertDispatchCurrent(f.request)).rejects.toMatchObject({
      code: "APP_INFERENCE_DISPATCH_EXPIRED",
    });
    await funding.release(f.request);
    expect(await balances(f.developer, f.scopeId)).toMatchObject({
      cash: "42.000000",
      reserved: "0.000000",
      expired: "2.000000",
    });
    await expect(
      funding.reserve({ ...f.request, logicalOperationId: `new:${randomUUID()}` }),
    ).rejects.toMatchObject({ code: "APP_INFERENCE_ENTITLEMENT" });
  });
  test("measured overage stays explicit in both durable funding records", async () => {
    const f = await fixture();
    const funding = await service();
    await funding.reserve(f.request);
    expect(await funding.settle({ ...f.request, actualAmountUsd: "2.250000" })).toMatchObject({
      collectedAmountUsd: "2.000000",
      uncollectedOverageUsd: "0.250000",
    });
    expect(
      (
        await client.query(
          "SELECT uncollected_overage_amount::text FROM billing_funding_reservations WHERE organization_id=$1",
          [f.developer],
        )
      ).rows,
    ).toEqual([
      { uncollected_overage_amount: "0.250000" },
      { uncollected_overage_amount: "0.250000" },
    ]);
  });
});

test("one callback owns dispatch while an unknown provider result retains both original reservations", async () => {
  const f = await fixture();
  const { admitAppSubscriptionInference } = await import("./app-subscription-inference-admission");
  const callbacks = await admitAppSubscriptionInference({
    actor: { ...f.request.actor, revalidate: async () => {} },
    developerOrganizationId: f.developer,
    developerAppScopeId: f.request.actor.appId,
    logicalOperationId: f.request.logicalOperationId,
    requestDigest: f.request.requestDigest,
    estimatedCostUsd: 2,
    revalidateDeveloperCredential: async () => {},
  });
  const attempts = await Promise.allSettled([
    callbacks.markProviderDispatched(),
    callbacks.markProviderDispatched(),
  ]);
  expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(attempts.filter((result) => result.status === "rejected")).toHaveLength(1);
  expect(await callbacks.settleUnknown()).toBeNull();
  expect(await balances(f.developer, f.scopeId)).toMatchObject({
    cash: "40.000000",
    available: "3.000000",
    reserved: "2.000000",
  });
  await callbacks.settle(1.25);
  await callbacks.settle(1.25);
  expect(await balances(f.developer, f.scopeId)).toMatchObject({
    cash: "40.750000",
    available: "3.750000",
    reserved: "0.000000",
  });
});

test.each(["trial", "pilot"])(
  "registered %s delegation HTTP boundary preserves payer isolation across failure, retry and mode denial",
  async (kind) => {
    const f = kind === "pilot" ? await pilotFixture() : await fixture();
    const clientId = randomUUID(),
      consentId = randomUUID();
    const secret = randomBytes(32).toString("base64url"),
      token = `ead_${randomBytes(32).toString("base64url")}`;
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    await client.query("INSERT INTO app_users(id,app_id,user_id) VALUES ($1,$2,$3)", [
      consentId,
      f.request.actor.appId,
      f.request.actor.actorUserId,
    ]);
    await client.query(
      `INSERT INTO app_client_registrations(id,app_id,owner_organization_id,billing_environment,secret_hashes,redirect_uris,allowed_scopes) VALUES ($1,$2,$3,'test',$4::jsonb,'["https://example.test/callback"]','["identity","inference"]')`,
      [clientId, f.request.actor.appId, f.developer, JSON.stringify([hash(secret)])],
    );
    await client.query(
      `INSERT INTO app_delegations(token_hash,authorization_code_hash,client_id,app_id,user_id,consent_id,organization_id,registration_revision,scopes,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,1,'["identity","inference"]',now()+interval '1 day')`,
      [
        hash(token),
        hash(randomUUID()),
        clientId,
        f.request.actor.appId,
        f.request.actor.actorUserId,
        consentId,
        f.buyerOrg,
      ],
    );
    const developerKey = `eliza_${randomBytes(24).toString("hex")}`;
    const developerKeyId = randomUUID(),
      developerUser = randomUUID();
    await client.query("INSERT INTO users(id,organization_id) VALUES ($1,$2)", [
      developerUser,
      f.developer,
    ]);
    await client.query(
      "INSERT INTO api_keys(id, name, key_hash, key_prefix, organization_id, user_id, is_active, rate_limit, usage_count, created_at, updated_at) VALUES ($1,'Scoped developer',$2,'eliza_fixture',$3,$4,true,1000,0,now(),now())",
      [developerKeyId, hash(developerKey), f.developer, developerUser],
    );
    await client.query("UPDATE apps SET api_key_id=$1 WHERE id=$2", [
      developerKeyId,
      f.request.actor.appId,
    ]);
    const { Hono } = await import("hono");
    const { createAppInferenceRoute } = await import(
      "../../../../api/v1/apps/[id]/inference/chat/completions/route"
    );
    const { settleReadOnlyApplicationInference } = await import(
      "./app-subscription-inference-admission"
    );
    const { settlementDigest } = await import("./settlement-digest");
    const { ElizaCloudClient } = await import("../../../../sdk/src/client");
    let providerCalls = 0;
    const router = new Hono<import("../../types/cloud-worker-env").AppEnv>();
    router.route(
      "/api/v1/apps/:id/inference/chat/completions",
      createAppInferenceRoute(async (request, options) => {
        if (
          request.headers.get("Authorization") !== `Bearer ${developerKey}` ||
          request.headers.has("X-App-Delegation") ||
          request.headers.has("Cookie") ||
          !options?.readOnlyScope
        )
          return new Response("Credential transport failed", { status: 401 });
        const { ctx, payer } = await options.readOnlyScope.authorize();
        if (
          payer.kind !== "application" ||
          payer.actor.developerOrganizationId !== ctx.orgId ||
          payer.availableUsd <= 0
        )
          throw new Error("Independent funding did not resolve");
        providerCalls++;
        const requestDigest = settlementDigest(await request.json());
        const logicalOperationId = request.headers.get("Idempotency-Key") ?? "";
        if (logicalOperationId === "operation:known-failure")
          return Response.json(
            { error: { message: "Controlled provider rejected request" } },
            { status: 422 },
          );
        await settleReadOnlyApplicationInference({
          actor: payer.actor,
          logicalOperationId,
          requestDigest,
          actualCost: 1.25,
        });
        return Response.json({
          choices: [{ message: { role: "assistant", content: "controlled model receipt" } }],
        });
      }),
    );
    const executionContext = {
      waitUntil: (_promise: Promise<unknown>) => {},
      passThroughOnException: () => {},
    };
    let mode: "test" | "live" = "test";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) =>
        router.fetch(
          request,
          {
            DATABASE_URL: process.env.DATABASE_URL,
            APP_INFERENCE_EXECUTION_ENVIRONMENT: mode,
          } as import("../../types/cloud-worker-env").Bindings,
          executionContext,
        ),
    });
    try {
      const sdk = new ElizaCloudClient({ apiBaseUrl: server.url.href }).appInference(
        f.request.actor.appId,
        { clientId, clientSecret: secret, developerApiKey: developerKey },
      );
      const operation = {
        billingAccountId: f.request.actor.billingAccountId,
        productFamilyKey: "main",
        delegationToken: token,
        operationId: "operation:known-failure",
      };
      const body = {
        model: "controlled-model",
        messages: [{ role: "user" as const, content: "Preserved customer request" }],
      };
      await expect(sdk.createChatCompletion(operation, body)).rejects.toMatchObject({
        statusCode: 422,
      });
      expect(providerCalls).toBe(1);
      expect(await balances(f.developer, f.scopeId)).toMatchObject({
        cash: "42.000000",
        available: kind === "pilot" ? "25.000000" : "5.000000",
        reserved: "0.000000",
      });
      await expect(sdk.createChatCompletion(operation, body)).rejects.toMatchObject({
        statusCode: 422,
      });
      expect(providerCalls).toBe(2);
      mode = "live";
      await expect(
        sdk.createChatCompletion({ ...operation, operationId: "operation:mode-denied" }, body),
      ).rejects.toMatchObject({
        statusCode: 403,
      });
      expect(providerCalls).toBe(2);
      mode = "test";
      const successful = { ...operation, operationId: "operation:succeeded" };
      expect(
        (await sdk.createChatCompletion(successful, body)).choices?.[0]?.message?.content,
      ).toBe("controlled model receipt");
      expect(providerCalls).toBe(3);
      await sdk.createChatCompletion(successful, body);
      expect(providerCalls).toBe(4);
      expect(await balances(f.developer, f.scopeId)).toMatchObject({
        cash: "40.750000",
        available: kind === "pilot" ? "23.750000" : "3.750000",
        reserved: "0.000000",
      });
      await client.query("UPDATE app_delegations SET revoked_at=now() WHERE token_hash=$1", [
        hash(token),
      ]);
      await expect(
        sdk.createChatCompletion({ ...operation, operationId: "operation:revoked" }, body),
      ).rejects.toMatchObject({ statusCode: 401 });
      expect(providerCalls).toBe(4);
    } finally {
      server.stop(true);
    }
  },
);

async function pilotFixture(creditBalance = "42.000000", expiresSoon = false) {
  const developer = randomUUID();
  const buyerOrg = randomUUID();
  const principal = randomUUID();
  const merchantId = randomUUID();
  const app = randomUUID();
  const plan = randomUUID();
  await client.query("INSERT INTO organizations(id,credit_balance) VALUES ($1,$2)", [
    developer,
    creditBalance,
  ]);
  await client.query("INSERT INTO organizations(id,credit_balance) VALUES ($1,0)", [buyerOrg]);
  await client.query("INSERT INTO users(id,organization_id) VALUES ($1,$2)", [principal, buyerOrg]);
  await client.query("INSERT INTO apps(id,organization_id) VALUES ($1,$2)", [app, developer]);
  await client.query(
    "INSERT INTO billing_merchants(id,organization_id,provider_account_key,stripe_account_id,livemode,enabled) VALUES ($1,$2,$3,$3,false,true)",
    [merchantId, developer, `acct_${randomUUID().replaceAll("-", "")}`],
  );
  const { dbWrite } = await import("../../db/helpers");
  const { appBillingPlanRevisions } = await import("../../db/schemas/app-billing");
  const original = await repository.getPlan({ appId: appA, planRevisionId: planA });
  await dbWrite
    .insert(appBillingPlanRevisions)
    .values({ ...original, id: plan, app_id: app, merchant_id: merchantId });
  const account = await repository.createAccount({
    appId: app,
    externalAccountKey: randomUUID(),
    displayName: "Pilot",
    principalUserId: principal,
  });
  const scope = await repository.resolveScope({
    appId: app,
    billingAccountId: account.id,
    productFamilyKey: "main",
    merchantId,
    actorUserId: principal,
  });
  const campaign = randomUUID();
  const code = randomBytes(24).toString("base64url");
  const { appPilotCodeDigest, appPilotRedemptionsRepository } = await import(
    "../../db/repositories/app-pilot-redemptions"
  );
  await client.query(
    "INSERT INTO app_pilot_campaigns(id,app_id,plan_revision_id,livemode,code_digest,maximum_redemptions,opens_at,closes_at) VALUES ($1,$2,$3,false,$4,1,now()-interval '1 day',now()+interval '1 day')",
    [campaign, app, plan, appPilotCodeDigest(code)],
  );
  await client.query(
    "INSERT INTO app_pilot_invitations(campaign_id,eligibility_principal_id) VALUES ($1,$2)",
    [campaign, scope.eligibilityPrincipalId],
  );
  const input = {
    appId: app,
    livemode: false,
    scopeId: scope.scopeId,
    actorUserId: principal,
    code,
  };
  let redeemed;
  if (expiresSoon) {
    // Retained six-month source near expiry; production redemption uses the current DB clock.
    const [redemption] = (
      await client.query(
        `WITH starts AS (SELECT clock_timestamp() - interval '6 months' + interval '3 seconds' AS at)
      INSERT INTO app_pilot_redemptions(campaign_id,app_id,livemode,eligibility_principal_id,billing_scope_id,plan_revision_id,redeemed_by_user_id,starts_at,ends_at)
      SELECT $1,$2,false,$3,$4,$5,$6,at,((at AT TIME ZONE 'UTC') + interval '6 months') AT TIME ZONE 'UTC' FROM starts RETURNING *`,
        [campaign, app, scope.eligibilityPrincipalId, scope.scopeId, plan, principal],
      )
    ).rows as import("../../db/schemas/app-pilot-redemptions").AppPilotRedemption[];
    if (!redemption) throw new Error("Missing retained pilot fixture");
    const { writeTransaction } = await import("../../db/helpers");
    const { publishAppPilotAccess } = await import("../../db/repositories/app-pilot-access");
    await writeTransaction((tx) => publishAppPilotAccess(tx, scope, redemption.id));
    redeemed = { redemption, replayed: false };
  } else redeemed = await appPilotRedemptionsRepository.redeem(input);
  const request: import("./app-inference-funding").AppInferenceFundingRequest = {
    actor: {
      appId: app,
      billingAccountId: account.id,
      productFamilyKey: "main",
      environment: "test",
      developerOrganizationId: developer,
      actorUserId: principal,
    },
    logicalOperationId: `pilot-inference:${randomUUID()}`,
    requestDigest: digest,
    estimatedAmountUsd: "2.000000",
  };
  return {
    request,
    scope,
    scopeId: scope.scopeId,
    developer,
    buyerOrg,
    campaign,
    redeemed,
    input,
    plan,
  };
}

describe("sponsored pilot funding", () => {
  test("redemption atomically publishes six months, funds real usage once and has no Stripe obligation", async () => {
    const f = await pilotFixture();
    const funding = await service();
    const periods = (
      await client.query(
        "SELECT granted_amount::text,available_amount::text FROM subscription_allowance_periods WHERE pilot_redemption_id=$1",
        [f.redeemed.redemption.id],
      )
    ).rows;
    expect(periods).toHaveLength(6);
    expect(
      periods.every((row) => (row as { granted_amount: string }).granted_amount === "25.000000"),
    ).toBe(true);
    const reservations = await Promise.all([
      funding.reserve(f.request),
      funding.reserve(f.request),
    ]);
    expect(reservations.filter((r) => r.dispatchGranted)).toHaveLength(1);
    await funding.assertDispatchCurrent(f.request);
    expect(await funding.settle({ ...f.request, actualAmountUsd: "1.250000" })).toMatchObject({
      status: "finalized",
      collectedAmountUsd: "1.250000",
    });
    expect(await funding.settle({ ...f.request, actualAmountUsd: "1.250000" })).toMatchObject({
      replayed: true,
    });
    expect(
      (
        await client.query("SELECT credit_balance::text cash FROM organizations WHERE id=$1", [
          f.developer,
        ])
      ).rows,
    ).toEqual([{ cash: "40.750000" }]);
    expect(
      (
        await client.query(
          "SELECT count(*)::integer n FROM billing_subscriptions WHERE billing_scope_id=$1",
          [f.scope.scopeId],
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
    await expect(
      repository.prepareCommand({
        scopeId: f.scope.scopeId,
        actorUserId: f.request.actor.actorUserId,
        kind: "checkout",
        payload: {
          version: 1,
          domain: "buyer",
          action: "trial",
          planRevisionId: f.plan,
          quantity: 1,
        },
        targetPlanRevisionId: f.plan,
        quantity: 1,
        idempotencyKey: randomUUID(),
        requestDigest: digest,
        expectedSubscriptionRevision: null,
      }),
    ).rejects.toThrow("Pilot access is active");
    const replay = await (
      await import("../../db/repositories/app-pilot-redemptions")
    ).appPilotRedemptionsRepository.redeem(f.input);
    expect(replay).toEqual({ ...f.redeemed, replayed: true });
    expect(
      (
        await client.query(
          "SELECT count(*)::integer n FROM subscription_allowance_periods WHERE pilot_redemption_id=$1",
          [f.redeemed.redemption.id],
        )
      ).rows,
    ).toEqual([{ n: 6 }]);
  });
  test("campaign revocation stops a reserved dispatch and new spending while cancellation preserves accounting", async () => {
    const f = await pilotFixture();
    const funding = await service();
    await funding.reserve(f.request);
    await client.query("UPDATE app_pilot_campaigns SET revoked_at=clock_timestamp() WHERE id=$1", [
      f.campaign,
    ]);
    await expect(funding.assertDispatchCurrent(f.request)).rejects.toThrow("expired or changed");
    await expect(
      funding.reserve({ ...f.request, logicalOperationId: `pilot-inference:${randomUUID()}` }),
    ).rejects.toThrow("does not currently grant");
    await funding.release(f.request);
    expect(
      (
        await client.query("SELECT credit_balance::text cash FROM organizations WHERE id=$1", [
          f.developer,
        ])
      ).rows,
    ).toEqual([{ cash: "42.000000" }]);
  });
  test("a later provider subscription cannot revive a revoked pilot reservation", async () => {
    const f = await pilotFixture();
    const funding = await service();
    await funding.reserve(f.request);
    await client.query("UPDATE app_pilot_campaigns SET revoked_at=clock_timestamp() WHERE id=$1", [
      f.campaign,
    ]);
    const command = await repository.prepareCommand({
      scopeId: f.scope.scopeId,
      actorUserId: f.request.actor.actorUserId,
      kind: "checkout",
      payload: {
        version: 1,
        domain: "buyer",
        action: "trial",
        planRevisionId: f.plan,
        quantity: 1,
      },
      targetPlanRevisionId: f.plan,
      quantity: 1,
      idempotencyKey: randomUUID(),
      requestDigest: digest,
      expectedSubscriptionRevision: null,
    });
    const trial = await repository.claimTrial({
      scopeId: f.scope.scopeId,
      commandId: command.id,
      planRevisionId: f.plan,
    });
    await projectTrial(
      { scope: f.scope, command },
      trial,
      f.plan,
      f.scope.merchantId,
      f.scope.merchantKey,
      f.request.actor.actorUserId,
    );
    const fresh = { ...f.request, logicalOperationId: `new-subscription:${randomUUID()}` };
    expect((await funding.reserve(fresh)).dispatchGranted).toBe(true);
    await funding.assertDispatchCurrent(fresh);
    await expect(funding.assertDispatchCurrent(f.request)).rejects.toThrow("expired or changed");
    await funding.release(f.request);
    await funding.release(fresh);
  });
  test("unfunded developer cannot spend a participant's pilot allowance", async () => {
    const f = await pilotFixture("1.000000");
    await expect((await service()).reserve(f.request)).rejects.toThrow(
      "insufficient infrastructure",
    );
    expect(
      (
        await client.query(
          "SELECT sum(reserved_amount)::text reserved FROM subscription_allowance_periods WHERE pilot_redemption_id=$1",
          [f.redeemed.redemption.id],
        )
      ).rows,
    ).toEqual([{ reserved: "0.000000" }]);
  });
  test("six-month expiry denies dispatch and releases into expired funds without rollover", async () => {
    const f = await pilotFixture("42.000000", true);
    const funding = await service();
    // Some calendar dates cannot be a six-month anniversary (for example March 31).
    // On those dates the retained fixture is already expired; exercise immediate denial.
    if (new Date(f.redeemed.redemption.ends_at).getTime() <= Date.now()) {
      await expect(funding.reserve(f.request)).rejects.toThrow("does not currently grant");
      return;
    }
    await funding.reserve(f.request);
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Math.max(0, new Date(f.redeemed.redemption.ends_at).getTime() - Date.now()) + 150,
      ),
    );
    await expect(funding.assertDispatchCurrent(f.request)).rejects.toThrow("expired or changed");
    await expect(
      funding.reserve({ ...f.request, logicalOperationId: `expired:${randomUUID()}` }),
    ).rejects.toThrow("does not currently grant");
    await funding.release(f.request);
    expect(
      (
        await client.query(
          "SELECT reserved_amount::text reserved,expired_amount::text expired FROM subscription_allowance_periods WHERE pilot_redemption_id=$1 ORDER BY period_start DESC LIMIT 1",
          [f.redeemed.redemption.id],
        )
      ).rows,
    ).toEqual([{ reserved: "0.000000", expired: "2.000000" }]);
  });
  test("future monthly allowance cannot be reserved early or increased after publication", async () => {
    const f = await pilotFixture();
    const rows = (
      await client.query(
        "SELECT id FROM subscription_allowance_periods WHERE pilot_redemption_id=$1 ORDER BY period_start",
        [f.redeemed.redemption.id],
      )
    ).rows as { id: string }[];
    await expect(
      client.query(
        "UPDATE subscription_allowance_periods SET granted_amount=26,available_amount=26 WHERE id=$1",
        [rows[1]!.id],
      ),
    ).rejects.toThrow("immutable");
    const { writeTransaction } = await import("../../db/helpers");
    const { subscriptionAllowanceRepository } = await import(
      "../../db/repositories/subscription-allowance"
    );
    const { microsToMoney } = await import(
      "../../db/repositories/subscription-funding-reservations"
    );
    await expect(
      writeTransaction((tx) =>
        subscriptionAllowanceRepository.reserve(tx, {
          organizationId: f.developer,
          billingScope: { scopeId: f.scope.scopeId, merchantKey: f.scope.merchantKey },
          periodId: rows[1]!.id,
          logicalOperationId: `future:${randomUUID()}`,
          requestDigest: digest,
          requestedAmount: microsToMoney(1000000n),
          allowanceAmount: microsToMoney(1000000n),
          purchasedCreditAmount: microsToMoney(0n),
          purchasedCreditReservationTransactionId: null,
        }),
      ),
    ).rejects.toThrow("expired at post-lock");
  });
});
