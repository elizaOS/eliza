/** Public generation streams across one read-only admission while primary and mutable stores are held. */

import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { withInferenceBody } from "@elizaos/cloud-shared/lib/utils/settle-off-response-path";
import { Hono } from "hono";
import { Miniflare } from "miniflare";
import { startInferenceRedis } from "./helpers/inference-redis";

process.env.DATABASE_URL = "pglite://memory";
process.env.NODE_ENV = "test";
process.env.ENVIRONMENT = "single-store-fixture";
process.env.MOCK_REDIS = "1";
process.env.CEREBRAS_API_KEY = "cerebras-key-for-single-store-call-test";
process.env.INFERENCE_PASSTHROUGH_STREAMING = "true";
process.env.OPENAI_BASE_URL = "https://api.openai.com/v1";
process.env.SECRETS_MASTER_KEY = createHash("sha256")
  .update(crypto.randomUUID())
  .digest("hex");
process.env.OPENAI_API_KEY = "openai-key-for-single-store-call-test";
process.env.INFERENCE_PASSTHROUGH_EMBEDDINGS = "true";
process.env.CACHE_BACKEND = "memory";
setDefaultTimeout(120_000);

const { getPgliteClientForTests, closeDatabaseConnectionsForTests } =
  await import("@elizaos/cloud-shared/db/client");
const { cache } = await import("@elizaos/cloud-shared/lib/cache/client");
const { CacheKeys, CacheTTL } = await import(
  "@elizaos/cloud-shared/lib/cache/keys"
);
const { runWithCloudBindingsAsync } = await import(
  "@elizaos/cloud-shared/lib/runtime/cloud-bindings"
);
const { runWithRequestContext } = await import(
  "@elizaos/cloud-shared/lib/runtime/request-context"
);
const authCache = await import(
  "@elizaos/cloud-shared/lib/services/inference-auth-cache"
);
const authContext = await import(
  "@elizaos/cloud-shared/lib/services/inference-auth-context"
);
const pricing = await import("@elizaos/cloud-shared/lib/pricing");
const flatPricing = await import(
  "@elizaos/cloud-shared/lib/services/ai-pricing"
);
const billing = await import("@elizaos/cloud-shared/lib/services/ai-billing");
const ledger = await import(
  "@elizaos/cloud-shared/lib/services/ai-billing-settled"
);
const fastPath = await import(
  "@elizaos/cloud-shared/lib/services/inference-billing-fast-path"
);
const snapshots = await import(
  "@elizaos/cloud-shared/lib/services/inference-admission-snapshot"
);
const teamPool = await import(
  "@elizaos/cloud-shared/lib/services/team-credential-pool"
);
const { setRuntimeR2Bucket } = await import(
  "@elizaos/cloud-shared/lib/storage/r2-runtime-binding"
);
let speechStorage: Miniflare;
const stewardClient = await import(
  "@elizaos/cloud-shared/lib/auth/steward-client"
);
const { requireGenerativeRouteCaller } = await import(
  "../src/lib/generative-route-auth"
);
const { handleChatCompletionsPOST } = await import(
  "../v1/chat/completions/route"
);
const routes = {
  prompts: (await import("../v1/generate-prompts/route")).default,
  messages: (await import("../v1/messages/route")).default,
  embeddings: (await import("../v1/embeddings/route")).default,
  tts: (await import("../v1/voice/tts/route")).default,
  legacyTts: (await import("../elevenlabs/tts/route")).default,
  legacyStt: (await import("../elevenlabs/stt/route")).default,
  stt: (await import("../v1/voice/stt/route")).default,
  warm: (await import("../v1/inference/warm/route")).default,
} as unknown as Record<
  | "messages"
  | "prompts"
  | "embeddings"
  | "tts"
  | "stt"
  | "legacyTts"
  | "legacyStt"
  | "warm",
  {
    request(
      url: string,
      init: RequestInit,
      env: Record<string, unknown>,
      executionCtx: unknown,
    ): Response | Promise<Response>;
  }
>;

type Snapshot =
  import("@elizaos/cloud-shared/lib/services/inference-auth-cache").InferenceAdmissionSnapshot;
type AuthEntry =
  import("@elizaos/cloud-shared/lib/services/inference-auth-cache").InferenceAuthContext;

const ORG = "94000000-0000-4000-8000-000000000001";
const USER = "95000000-0000-4000-8000-000000000001";
const PROVIDER_HOSTS = new Set([
  "api.cerebras.ai",
  "api.openai.com",
  "api.cartesia.ai",
  "api.elevenlabs.io",
  "api.deepgram.com",
  "openrouter.ai",
]);
const AUTH_ENTRY_KEY_PREFIX = CacheKeys.inference
  .authContext("\u0000")
  .split("\u0000")[0]!;
/** A signed-in session's cached decision: that caller's one auth read. */
const SESSION_ENTRY_KEY_PREFIX = CacheKeys.inference
  .sessionAuthContext("\u0000")
  .split("\u0000")[0]!;

/** Strict requests count attempted I/O before it can wait. Legacy controls count completed calls. */
const counts = { cacheReads: 0, gateCalls: 0, primary: 0 };
let primaryHold: Promise<void> = Promise.resolve();
let strictBodyOpen = false;
const outstandingCalls = new Set<Call>();
let releaseOutstandingStore = () => {};
const gatePaths: string[] = [];
const confirmedSupplierCosts: number[] = [];
const exposureOwners = new Set<string>();
const issuedSpeechPermits: Array<{
  provider: string;
  maximumMicros: number;
  endsAt: number;
}> = [];
let atProvider: typeof counts | undefined;
let providerCalls = 0;
let providerAuthorization: string | null = null;
let providerDestination: string | undefined;
let providerModel: string | undefined;
let providerOutputLimit: number | undefined;
let routedPreference: unknown;
let directServiceTier: unknown;
const pricingWhileServing: boolean[] = [];
const elevenFixtureKey = "eleven-key-for-single-store-call-test";
const ownVoice = "OwnedVoice01abcDEFGHI";
const libraryVoice = "LibraryVoice02abcDEFG";
const voiceMetadataLookups: { id: string; bodyOpen: boolean }[] = [];
let cartesiaRecording: File | undefined;
let firstLineLookups = 0;
let firstLineLookupsAtProvider = 0;
let cartesiaAudio: (() => ReadableStream<Uint8Array>) | undefined;
/** A test's own gate answer for a path; undefined falls through to the default. */
let gateReply: ((path: string) => Response | undefined) | undefined;
/**
 * Gate calls wait for the request to return, so an awaited one would stall
 * it. Cleared only by tests of callers that are meant to await the gate.
 */
let gateHeld = false;
let debitedBalanceUsd = 9.99;
const spies: Array<{ mockRestore(): void }> = [];
const realFetch = globalThis.fetch;

function gateNamespace(exposure: boolean) {
  return {
    getByName(name: string) {
      return {
        async fetch(request: Request) {
          const strict = strictBodyOpen;
          if (strict) counts.gateCalls += 1;
          if (gateHeld) await primaryHold;
          if (!strict) counts.gateCalls += 1;
          const path = new URL(request.url).pathname;
          if (exposure !== (path === "/public-inference-exposure"))
            throw Error("wrong budget namespace");
          gatePaths.push(path);
          if (path === "/public-inference-exposure") {
            const namespace =
              await speechStorage.getDurableObjectNamespace("EXPOSURE");
            exposureOwners.add(name);
            const holder = namespace.get(namespace.idFromName(name));
            const payload = await request.text();
            const command = JSON.parse(payload);
            if (
              command.action === "close" &&
              command.outcome?.kind === "confirmed"
            )
              confirmedSupplierCosts.push(command.outcome.providerMicros);
            const response = await holder.fetch(request.url, {
              method: request.method,
              headers: { "content-type": "application/json" },
              body: payload,
            });
            const body = response.status === 204 ? null : await response.text();
            if (response.status === 201 && command.action === "issue" && body) {
              const issued = JSON.parse(body);
              issuedSpeechPermits.push({
                provider: command.provider,
                maximumMicros: issued.maximumMicros,
                endsAt: issued.endsAt,
              });
            }
            return new Response(body, { status: response.status });
          }
          const reply = gateReply?.(path);
          if (reply) return reply;
          if (path === "/rate-limit")
            return Response.json({
              allowed: true,
              remaining: 59,
              resetAt: Date.now() + 60_000,
            });
          if (path.startsWith("/lease-dispatched"))
            return Response.json({
              admitted: true,
              dispatched: true,
              availableUsd: 9,
              requiredUsd: 1,
            });
          if (path === "/settlement-fence")
            return Response.json({
              settlementFenced: true,
              estimatedCostUsd: 1,
            });
          if (path === "/settle") return Response.json({ settled: true });
          return Response.json({
            allowed: true,
            committed: true,
            hydrated: true,
          });
        },
      };
    },
  };
}

const bindings = {
  ENVIRONMENT: "single-store-fixture",
  ELEVENLABS_API_KEY: elevenFixtureKey,
  PUBLIC_INFERENCE_EXPOSURE_LIMITS: JSON.stringify({
    unitPricesMicros: { elevenlabs: { eleven_multilingual_v2: 300 } },
  }),
  INFERENCE_ADMISSION_GATES: gateNamespace(false),
  PUBLIC_INFERENCE_EXPOSURES: gateNamespace(true),
};

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    authority: {
      generation: "1",
      source: "legacy",
      sourceSubscriptionId: null,
      sourceRevision: null,
      projectionRevision: null,
      catalogVersion: null,
      effectiveFrom: "2020-01-01T00:00:00.000Z",
      effectiveUntil: null,
    },
    subscriptionFunded: false,
    balance: { balanceUsd: 10, balanceAt: Date.now(), balanceRevision: "1" },
    rateLimits: {
      completionsRpm: 60,
      embeddingsRpm: 60,
      standardRpm: 60,
      strictRpm: 15,
    },
    billingHold: false,
    ...overrides,
  };
}

let sequence = 0;
function newKey(): { rawKey: string; keyHash: string; id: string } {
  sequence += 1;
  const rawKey = `eliza_single_store_call_${sequence}_${Date.now()}`;
  return {
    rawKey,
    keyHash: createHash("sha256").update(rawKey).digest("hex"),
    id: crypto.randomUUID(),
  };
}

async function seedEntry(
  key: { keyHash: string; id: string; rawKey: string },
  admission: Snapshot,
  overrides: Partial<AuthEntry> = {},
): Promise<void> {
  const entry: AuthEntry = {
    v: authCache.INFERENCE_AUTH_CONTEXT_VERSION,
    cachedAt: Date.now(),
    userId: USER,
    orgId: ORG,
    apiKeyId: key.id,
    apiKeyRateLimit: 1000,
    apiKeyExpiresAt: null,
    keyHash: key.keyHash,
    appScopeId: null,
    admission,
    ...overrides,
  };
  const outcome = await cache.setWithOutcome(
    CacheKeys.inference.authContext(key.keyHash),
    entry,
    CacheTTL.inference.authContext,
    { keyClass: "inference_auth" },
  );
  expect(outcome.kind).toBe("written");
  await seedChatProjection(
    key.rawKey,
    entry,
    entry.apiKeyExpiresAt ?? Date.now() + 3_600_000,
  );
}

/** The key's row in the primary, read by the off-response entry rewrite. */
async function seedPrimaryKey(
  key: {
    keyHash: string;
    id: string;
  },
  organizationId = ORG,
  userId = USER,
): Promise<void> {
  await getPgliteClientForTests().query(
    `INSERT INTO api_keys(id, name, key_hash, key_prefix, organization_id, user_id, rate_limit,
       is_active, usage_count, created_at, updated_at, user_created)
     VALUES ($1, $2, $3, 'eliza_si', $4, $5, 1000, true, 0, now(), now(), true)`,
    [key.id, `single-store-${key.id}`, key.keyHash, organizationId, userId],
  );
}

async function readEntry(key: { keyHash: string }): Promise<unknown> {
  return await cache.get(CacheKeys.inference.authContext(key.keyHash));
}

let inferenceRedis: Awaited<ReturnType<typeof startInferenceRedis>>;
let redisClient: typeof inferenceRedis.client;

const keyHash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const inferencePrefix =
  "inference:readonly:v1:" + keyHash(bindings.ENVIRONMENT) + ":";
const chatProjectionKey = (credential: string, provider = "cerebras-api") =>
  inferencePrefix +
  "credential:" +
  keyHash(JSON.stringify(["", credential, "", "", provider]));

async function seedChatProjection(
  credential: string,
  ctx:
    | AuthEntry
    | import("@elizaos/cloud-shared/lib/services/inference-auth-cache").InferenceSessionAuthContext,
  expiresAt: number,
  pooled?: string,
) {
  await redisClient.set(
    chatProjectionKey(credential),
    JSON.stringify({
      kind: "authorized",
      ctx,
      payer: { kind: "organization" },
      expiresAt,
      checkedAt: Date.now(),
      poolCredentialId: pooled,
    }),
  );
  if (!pooled) {
    const { prepareReadonlyLanguageCapacity } = await import(
      "@elizaos/cloud-shared/lib/services/readonly-inference"
    );
    await runWithCloudBindingsAsync(bindings, () =>
      prepareReadonlyLanguageCapacity(
        {
          ctx,
          payer: { kind: "organization" },
          standingUntil: Math.min(expiresAt, Date.now() + 60_000),
          credentialDigest: chatProjectionKey(credential).split(":").at(-1)!,
        },
        {
          service: "chat",
          input: "text",
          requestedModel: "qwen-3.8-27b",
          billingSource: "cerebras",
        },
      ),
    );
  }
  const rates =
    inferencePrefix +
    "price:" +
    keyHash(
      JSON.stringify([
        "chat",
        "qwen-3.8-27b",
        "cerebras",
        pooled ? "gateway" : "cerebras",
      ]),
    );
  await redisClient.set(
    rates,
    JSON.stringify({ input: 0.00002, output: 0.00002 }),
  );
}

interface Call {
  response: Response;
  beforeProvider: typeof counts | undefined;
  beforeResponse: typeof counts;
  background: Promise<unknown>[];
  releaseWrites(): void;
}

type ExecutionCtx = { waitUntil(task: Promise<unknown>): void };

/** One Worker request; held store calls are released once it has returned. */
async function serve(
  run: (executionCtx: ExecutionCtx) => Response | Promise<Response>,
  strict = true,
): Promise<Call> {
  for (const previous of outstandingCalls) await finish(previous);
  strictBodyOpen = strict;
  const background: Promise<unknown>[] = [];
  counts.cacheReads = 0;
  counts.gateCalls = 0;
  counts.primary = 0;
  gatePaths.length = 0;
  atProvider = undefined;
  let releasePrimary = () => {};
  primaryHold = new Promise<void>((resolve) => {
    releasePrimary = resolve;
    releaseOutstandingStore = resolve;
  });
  const requestStore: Record<string, unknown> = {};
  const executionCtx = {
    waitUntil(task: Promise<unknown>) {
      background.push(task);
    },
    passThroughOnException() {},
    props: {},
  };
  const response = await runWithCloudBindingsAsync(bindings, () =>
    runWithRequestContext(requestStore, () =>
      withInferenceBody(executionCtx, new AbortController().signal, () =>
        Promise.resolve(run(executionCtx)),
      ),
    ),
  );
  // workerd does not carry the request's async store into a stream's pull or
  // cancel, where a streamed response is settled. Bun does, so the store is
  // emptied here: nothing that runs after the response may depend on it.
  for (const name of Object.keys(requestStore)) delete requestStore[name];
  const beforeResponse = { ...counts };
  const call = {
    response,
    beforeProvider: atProvider,
    beforeResponse,
    background,
    releaseWrites() {
      strictBodyOpen = false;
      releasePrimary();
    },
  };
  outstandingCalls.add(call);
  if (!strict) call.releaseWrites();
  return call;
}

function chat(
  rawKey: string,
  stream = true,
  model = "cerebras/qwen-3.8-27b",
  limits: { max_tokens?: number; max_completion_tokens?: number } = {},
): Promise<Call> {
  return serve((executionCtx) =>
    handleChatCompletionsPOST(
      new Request("https://api.eliza.app/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          ...limits,
          messages: [{ role: "user", content: "hello" }],
          ...(stream && {
            stream: true,
            stream_options: { include_usage: true },
          }),
        }),
      }),
      { executionCtx },
    ),
  );
}

const ROUTE_ENV = {
  ELEVENLABS_API_KEY: elevenFixtureKey,
  CARTESIA_API_KEY: "cartesia-key-for-single-store-call-test",
  DEEPGRAM_API_KEY: "deepgram-key-for-single-store-call-test",
  VOICE_BATCH_STT_PROVIDER: "deepgram",
  CARTESIA_STT_USD_PER_CREDIT: "0.00033",
};

function route(name: keyof typeof routes, init: RequestInit): Promise<Call> {
  return serve(
    (executionCtx) =>
      routes[name].request(
        "https://api.eliza.app/",
        init,
        ROUTE_ENV,
        executionCtx,
      ),
    name !== "warm" && name !== "embeddings",
  );
}

/** One second of 16 kHz mono PCM silence in a WAV container. */
function wavFile(): File {
  const samples = 16_000;
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1)
      bytes[offset + i] = value.charCodeAt(i);
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples * 2, true);
  return new File([bytes], "speech.wav", { type: "audio/wav" });
}

/** Drain the stream and every task the request registered, including nested ones. */
async function finish(call: Call): Promise<void> {
  if (!outstandingCalls.delete(call)) return;
  if (!call.response.bodyUsed) await call.response.text();
  call.releaseWrites();
  for (let settled = 0; settled < call.background.length; ) {
    const pending = call.background.slice(settled);
    settled = call.background.length;
    await runWithCloudBindingsAsync(bindings, () =>
      Promise.allSettled(pending),
    );
  }
}

async function warmReadonlyInference(invoke: () => Promise<Call>) {
  const call = await invoke();
  const status = call.response.status;
  await finish(call);
  expect(status).toBe(503);
}

beforeAll(async () => {
  inferenceRedis = await startInferenceRedis(async (command) => {
    if (command === "EVAL_RO") counts.cacheReads++;
    else {
      if (strictBodyOpen) counts.cacheReads++;
      await primaryHold;
    }
  });
  redisClient = inferenceRedis.client;
  Object.assign(bindings, inferenceRedis.bindings);
  // The primary the off-response refreshes read: an organization with no
  // credit left, its owner, and the policy tables admission is read from.
  const exec = async (query: string) => {
    await getPgliteClientForTests().exec(query);
  };
  const { createBillingSnapshotFixture } = await import(
    "../../shared/src/db/repositories/account-billing-snapshot-test-fixture"
  );
  await createBillingSnapshotFixture(exec, "");
  await exec(`ALTER TABLE credit_transactions
    ALTER COLUMN id SET DEFAULT gen_random_uuid(),
    ADD COLUMN user_id uuid,
    ADD COLUMN description text,
    ADD COLUMN settled_at timestamp,
    ADD COLUMN created_at timestamp NOT NULL DEFAULT now()`);

  const { getTableConfig } = await import("drizzle-orm/pg-core");
  const {
    users,
    userModerationStatus,
    secrets,
    secretAuditLog,
    userCharacters,
  } = await import("@elizaos/cloud-shared/db/schemas");
  await exec("DROP TABLE users, user_characters CASCADE");
  for (const table of [
    users,
    userModerationStatus,
    secrets,
    secretAuditLog,
    userCharacters,
  ]) {
    const config = getTableConfig(table);
    await exec(
      `CREATE TABLE "${config.name}" (${config.columns
        .map(
          (column) =>
            `"${column.name}" ${"enumValues" in column && column.enumValues ? "text" : column.getSQLType()}`,
        )
        .join(", ")})`,
    );
  }
  await exec(
    "ALTER TABLE users ADD PRIMARY KEY(id); ALTER TABLE secrets ADD PRIMARY KEY(id); ALTER TABLE secrets ALTER COLUMN id SET DEFAULT gen_random_uuid()",
  );
  await exec(
    await readFile(
      new URL(
        "../../shared/src/db/migrations/0164_pooled_credentials.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  await exec(`INSERT INTO organizations(id, credit_balance, balance_revision, balance_decrease_revision, settings, is_active, auto_top_up_enabled, account_lifecycle_state)
    VALUES ('${ORG}', '0', 1, 0, '{}', true, false, 'active')`);
  await exec(`INSERT INTO users(id, organization_id, is_active, steward_user_id, role)
    VALUES ('${USER}', '${ORG}', true, 'subject_single_store', 'owner')`);

  const client = getPgliteClientForTests() as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  for (const method of ["query", "exec", "transaction"]) {
    const original = client[method]!.bind(client);
    client[method] = (...args: unknown[]) => {
      const strict = strictBodyOpen;
      if (strict) counts.primary += 1;
      return primaryHold.then(() => {
        if (!strict) counts.primary += 1;
        return original(...args);
      });
    };
  }
  // Every cache operation is a store call. Only a read of the auth entry may
  // run before the request returns; all others wait for it.
  const cacheMethods = cache as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const authEntryReads = new Set(["get", "getWithOutcome"]);
  for (const method of [
    "get",
    "getWithOutcome",
    "getWithSWR",
    "mget",
    "getAndDelete",
    "getOrSet",
    "wrapNullable",
    "set",
    "setWithOutcome",
    "setIfNotExists",
    "incr",
    "expire",
    "pexpire",
    "pttl",
    "del",
    "delConfirmed",
    "delPattern",
    "delPatternConfirmed",
    "scanByPrefix",
    "pushQueueHead",
    "getQueueLength",
    "moveQueueTail",
    "removeQueueValue",
    "listQueue",
  ]) {
    expect(typeof cacheMethods[method]).toBe("function");
    const original = cacheMethods[method]!.bind(cache);
    spies.push(
      spyOn(cacheMethods, method).mockImplementation(
        async (...args: unknown[]) => {
          const isAuthEntryRead =
            authEntryReads.has(method) &&
            (String(args[0]).startsWith(AUTH_ENTRY_KEY_PREFIX) ||
              String(args[0]).startsWith(SESSION_ENTRY_KEY_PREFIX));
          const strict = strictBodyOpen;
          if (strict) counts.cacheReads += 1;
          if (!isAuthEntryRead) await primaryHold;
          if (!strict) counts.cacheReads += 1;
          return original(...args);
        },
      ),
    );
  }
  await exec(
    await readFile(
      new URL(
        "../../shared/src/db/migrations/0119_add_tts_first_line_cache.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const owner = await Bun.build({
    entrypoints: [
      new URL("../src/public-inference-exposure.ts", import.meta.url).pathname,
    ],
    target: "browser",
    conditions: ["worker", "browser"],
    format: "esm",
  });
  if (!owner.success || !owner.outputs[0])
    throw new AggregateError(owner.logs, "Cannot build speech exposure owner");
  speechStorage = new Miniflare({
    modules: [
      {
        type: "ESModule",
        path: "worker.js",
        contents: `
        import { PublicInferenceExposure } from "./owner.js";
        export class TestExposure extends PublicInferenceExposure {
          constructor(state, env) {
            super(state, env);
            this.storage = state.storage;
          }
          async fetch(request) {
            if (new URL(request.url).pathname === "/reset-test-storage") {
              await this.storage.deleteAlarm();
              await this.storage.deleteAll();
              return new Response(null, {status: 204});
            }
            return super.fetch(request);
          }
        }
        export default {fetch() {return new Response();}};`,
      },
      {
        type: "ESModule",
        path: "owner.js",
        contents: await owner.outputs[0].text(),
      },
    ],
    durableObjects: {
      EXPOSURE: { className: "TestExposure", useSQLite: true },
    },
    bindings: {
      PUBLIC_INFERENCE_EXPOSURE_LIMITS: JSON.stringify({
        globalMicros: 10000000,
        accountMicros: 5000000,
        providers: {
          cerebras: 3000000,
          openai: 3000000,
          anthropic: 3000000,
          openrouter: 3000000,
          cartesia: 1000000,
          deepgram: 1000000,
          elevenlabs: 1000000,
        },
        maximumPerCallMicros: {
          cerebras: {
            [JSON.stringify(["chat", "qwen-3.8-27b", "text"])]: 10000,
            [JSON.stringify(["chat", "cerebras/qwen-3.8-27b", "text"])]: 10000,
          },
          openai: {
            [JSON.stringify(["chat", "gpt-4o", "text"])]: 10000,
            [JSON.stringify(["chat", "openai/gpt-5-mini", "text"])]: 10000,
          },
          deepgram: { "speech-to-text": 10000 },
          cartesia: { "text-to-speech": 10000 },
          elevenlabs: { "speech-to-text": 10000 },
        },
      }),
    },
    compatibilityDate: "2026-04-01",
    compatibilityFlags: ["nodejs_compat"],
    r2Buckets: ["BLOB"],
  });
  const exposureNamespace =
    await speechStorage.getDurableObjectNamespace("EXPOSURE");
  const exposure = exposureNamespace.get(
    exposureNamespace.idFromName("fixture-startup"),
  );
  expect(
    (await exposure.fetch("https://inference-admission.internal/bootstrap"))
      .status,
  ).toBe(404);
  const bucket = await speechStorage.getR2Bucket("BLOB");
  setRuntimeR2Bucket({
    async get(key) {
      firstLineLookups++;
      const object = await bucket.get(key);
      return (
        object && {
          customMetadata: object.customMetadata,
          text: () => object.text(),
          arrayBuffer: () => object.arrayBuffer(),
        }
      );
    },
    async put(key, value, options) {
      if (!(value instanceof ArrayBuffer))
        throw new Error("Expected the speech service to write audio bytes");
      return bucket.put(key, value, {
        customMetadata: options?.customMetadata,
        httpMetadata: options?.httpMetadata,
      });
    },
    async delete(key) {
      return bucket.delete(key);
    },
  });
  await exec(
    await readFile(
      new URL(
        "../../shared/src/db/migrations/0064_add_ai_pricing_catalog.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  await exec(`INSERT INTO ai_pricing_entries(billing_source,provider,model,product_family,charge_type,unit,unit_price,source_kind,source_url)
    VALUES ('elevenlabs','elevenlabs','elevenlabs/eleven_flash_v2_5','tts','generation','character',0.0001,'fixture','fixture'),
           ('elevenlabs','elevenlabs','elevenlabs/eleven_multilingual_v2','tts','generation','character',0.0001,'fixture','fixture'),
           ('elevenlabs','elevenlabs','elevenlabs/scribe_v2','stt','generation','minute',0.03,'fixture','fixture')`);
  await exec(`INSERT INTO ai_pricing_entries(billing_source,provider,model,product_family,charge_type,unit,unit_price,source_kind,source_url)
      SELECT source, provider, model, 'language', charge, 'token', price, 'fixture','fixture'
      FROM (VALUES ('cerebras','cerebras','cerebras/qwen-3.8-27b'),('gateway','cerebras','cerebras/qwen-3.8-27b'),('bitrouter','qwen','qwen/qwen3.5-27b'),('openai','openai','openai/gpt-5-mini'),('openai','openai','openai/gpt-4o'),('gateway','openai','openai/gpt-5-mini'),('anthropic','anthropic','anthropic/claude-sonnet-4-6')) models(source,provider,model)
      CROSS JOIN (VALUES ('input',0.00002),('output',0.00002)) rates(charge,price)`);
  await exec(
    `INSERT INTO ai_pricing_entries(billing_source,provider,model,product_family,charge_type,unit,unit_price,source_kind,source_url) VALUES('openai','openai','openai/text-embedding-3-small','embedding','input','token',0.00002,'fixture','fixture')`,
  );
  await pricing.calculateCost(
    "text-embedding-3-small",
    "openai",
    1,
    0,
    "openai",
  );
  spies.push(
    spyOn(billing, "billUsage").mockResolvedValue({
      inputTokens: 3,
      outputTokens: 2,
      totalTokens: 5,
      totalCost: 0.01,
    } as Awaited<ReturnType<typeof billing.billUsage>>),
  );
  spies.push(
    spyOn(ledger, "recordSettledInferenceBilling").mockResolvedValue({
      usageRecord: null,
      record: {} as Awaited<
        ReturnType<typeof ledger.recordSettledInferenceBilling>
      >["record"],
    }),
  );
  spies.push(
    spyOn(fastPath, "debitInferenceCost").mockImplementation(
      async (_ctx, amountUsd) =>
        ({
          status: "collected",
          attemptedAmountUsd: amountUsd,
          collectedAmountUsd: amountUsd,
          newBalanceUsd: debitedBalanceUsd,
          balanceRevision: "2",
          transactionId: crypto.randomUUID(),
        }) as Awaited<ReturnType<typeof fastPath.debitInferenceCost>>,
    ),
  );
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const host = new URL(url).hostname;
    if (!PROVIDER_HOSTS.has(host)) return realFetch(input, init);
    const pathname = new URL(url).pathname;
    if (
      host === "openrouter.ai" &&
      pathname === "/api/v1/models/qwen/qwen3.5-27b/endpoints"
    ) {
      pricingWhileServing.push(strictBodyOpen);
      return Response.json({
        data: {
          id: "qwen/qwen3.5-27b",
          architecture: { output_modalities: ["text"] },
          endpoints: [
            {
              tag: "qualified-supplier/standard",
              service_tier: null,
              status: 0,
              context_length: 32_768,
              max_completion_tokens: 4096,
              pricing: {
                prompt: "0.000001",
                completion: "0.000005",
                input_cache_write: "0.000002",
              },
            },
          ],
        },
      });
    }
    if (host === "api.elevenlabs.io" && pathname.startsWith("/v1/voices/")) {
      const id = pathname.split("/").at(-1)!;
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      if (headers.get("xi-api-key") !== elevenFixtureKey)
        return new Response(null, { status: 401 });
      voiceMetadataLookups.push({ id, bodyOpen: strictBodyOpen });
      return Response.json({
        voice_id: id,
        category: "professional",
        is_owner: id === ownVoice,
        sharing: id === ownVoice ? null : { status: "enabled", rate: 12 },
      });
    }
    providerCalls += 1;
    providerDestination = host;
    atProvider = { ...counts };
    firstLineLookupsAtProvider = firstLineLookups;
    providerAuthorization = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    ).get("authorization");
    if (
      host === "api.openai.com" &&
      new URL(url).pathname.endsWith("/embeddings")
    )
      return Response.json({
        object: "list",
        data: [{ object: "embedding", index: 0, embedding: [0.25, 0.5] }],
        model: "text-embedding-3-small",
        usage: { prompt_tokens: 3, total_tokens: 3 },
      });
    if (host === "api.cartesia.ai" && pathname === "/stt") {
      const form =
        init?.body instanceof FormData
          ? init.body
          : await new Request(input, init).formData();
      const recording = form.get("file");
      if (recording instanceof File) cartesiaRecording = recording;
      return Response.json({
        text: "hello",
        duration: 1,
        language: "en",
        words: [],
      });
    }
    if (host === "api.cartesia.ai" || host === "api.elevenlabs.io")
      return new Response(
        cartesiaAudio?.() ?? new Uint8Array([0xff, 0xfb, 0x90, 0x00]),
        {
          headers: {
            "Content-Type": "audio/mpeg",
            ...(host === "api.elevenlabs.io" ? { "character-cost": "52" } : {}),
          },
        },
      );
    if (host === "api.deepgram.com")
      return Response.json({
        metadata: { duration: 1 },
        results: {
          channels: [
            {
              alternatives: [{ transcript: "hello", confidence: 1, words: [] }],
            },
          ],
          utterances: [],
        },
      });
    const body = JSON.parse(String(init?.body)) as {
      stream?: boolean;
      model: string;
      max_tokens?: number;
      max_completion_tokens?: number;
    };
    if (host === "openrouter.ai")
      routedPreference = Reflect.get(body, "provider");
    if (host === "api.openai.com")
      directServiceTier = Reflect.get(body, "service_tier");
    providerModel = body.model;
    providerOutputLimit = body.max_completion_tokens ?? body.max_tokens;
    const chunk = {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model: body.model,
    };
    if (body.stream) {
      return new Response(
        [
          `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          `data: ${JSON.stringify({ ...chunk, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }
    return Response.json({
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 1,
      model: body.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "hi" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
  }) as typeof fetch;
});

afterEach(async () => {
  strictBodyOpen = false;
  releaseOutstandingStore();
  for (const call of outstandingCalls) await finish(call);
  if (exposureOwners.size) {
    const namespace = await speechStorage.getDurableObjectNamespace("EXPOSURE");
    for (const name of exposureOwners) {
      const owner = namespace.get(namespace.idFromName(name));
      expect(
        (await owner.fetch("https://fixture/reset-test-storage")).status,
      ).toBe(204);
    }
    exposureOwners.clear();
  }
  providerCalls = 0;
  providerAuthorization = null;
  firstLineLookups = 0;
  firstLineLookupsAtProvider = 0;
  cartesiaAudio = undefined;
  gateReply = undefined;
  gateHeld = false;
  debitedBalanceUsd = 9.99;
  authContext.__clearInferenceApiKeyHydrations();
  snapshots.resetInferenceAdmissionMemoryCacheForTests();
});

afterAll(async () => {
  setRuntimeR2Bucket(null);
  await speechStorage?.dispose();
  globalThis.fetch = realFetch;
  for (const spy of spies) spy.mockRestore();
  await inferenceRedis?.close();
  await closeDatabaseConnectionsForTests();
});

for (const stream of [true, false]) {
  test(`a warm ${stream ? "streamed" : "buffered"} request reaches the provider after one read with the primary offline`, async () => {
    const key = newKey();
    await seedEntry(key, snapshot());
    const call = await chat(
      key.rawKey,
      stream,
      undefined,
      stream ? {} : { max_completion_tokens: 19 },
    );
    expect(call.response.status).toBe(200);
    expect(providerOutputLimit).toBe(stream ? 500 : 19);
    expect(providerCalls).toBe(1);
    expect(call.beforeProvider).toEqual({
      cacheReads: 1,
      gateCalls: 0,
      primary: 0,
    });
    await finish(call);
    expect(call.beforeResponse).toEqual({
      cacheReads: 1,
      gateCalls: 0,
      primary: 0,
    });
  });
}

test("conflicting output caps are rejected before accessing standing or contacting a provider", async () => {
  const call = await chat(newKey().rawKey, true, undefined, {
    max_tokens: 10,
    max_completion_tokens: 11,
  });
  expect(call.response.status).toBe(400);
  expect(call.beforeResponse).toEqual({
    cacheReads: 0,
    gateCalls: 0,
    primary: 0,
  });
  expect(providerCalls).toBe(0);
  await finish(call);
});

for (const stream of [false, true]) {
  test(`Messages delivers a ${stream ? "streamed" : "buffered"} completion from one account read`, async () => {
    const key = newKey();
    await seedEntry(key, snapshot());
    const call = await route("messages", {
      method: "POST",
      headers: {
        "X-API-Key": key.rawKey,
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "qwen-3.8-27b",
        max_tokens: 64,
        messages: [{ role: "user", content: "hello" }],
        stream,
      }),
    });
    try {
      expect(call.response.status).toBe(200);
      if (stream)
        expect(await call.response.text()).toContain("event: message_stop");
      else
        expect(await call.response.json()).toMatchObject({
          model: "qwen-3.8-27b",
          content: [{ type: "text", text: "hi" }],
        });
      expect(atProvider).toEqual({ cacheReads: 1, gateCalls: 0, primary: 0 });
      expect(providerCalls).toBe(1);
    } finally {
      await finish(call);
    }
  });
}

test("prompt suggestions deliver the OpenAI text from a single read before billing", async () => {
  const key = await fundedSpeechKey();
  const generate = () =>
    route("prompts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key.rawKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ seed: "weekday" }),
    });
  await warmReadonlyInference(generate);
  const call = await generate();
  try {
    expect(call.response.status).toBe(200);
    expect(await call.response.text()).toBe("hi");
    expect(providerOutputLimit).toBe(128);
    expect([providerDestination, providerModel, providerCalls]).toEqual([
      "api.openai.com",
      "gpt-4o",
      1,
    ]);
    expect(directServiceTier).toBe("default");
    expect(atProvider).toEqual({ cacheReads: 1, gateCalls: 0, primary: 0 });
    expect(call.beforeResponse).toEqual({
      cacheReads: 1,
      gateCalls: 0,
      primary: 0,
    });
  } finally {
    await finish(call);
  }
  await Promise.all(call.background);
  const ledger = await getPgliteClientForTests().query<{ balance: string }>(
    "SELECT o.credit_balance::text AS balance FROM organizations o JOIN api_keys k ON k.organization_id=o.id WHERE k.id=$1",
    [key.id],
  );
  expect(Number(ledger.rows[0]!.balance)).toBeLessThan(10);
});

test("a billing hold in the entry is refused with 402 before provider dispatch", async () => {
  const key = newKey();
  await seedEntry(key, snapshot({ billingHold: true }));
  const call = await chat(key.rawKey);
  expect(call.response.status).toBe(402);
  expect((await call.response.json()) as unknown).toMatchObject({
    error: { type: "insufficient_quota", code: "billing_hold_active" },
  });
  expect(providerCalls).toBe(0);
  expect(call.beforeResponse.gateCalls).toBe(0);
  expect(call.beforeResponse.primary).toBe(0);
});

test("an exhausted plan allowance is refused with allowance_exhausted and its reset time", async () => {
  const key = newKey();
  const resetsAt = "2030-01-01T00:00:00.000Z";
  const base = snapshot();
  await seedEntry(
    key,
    snapshot({
      authority: { ...base.authority, effectiveUntil: resetsAt },
      subscriptionFunded: true,
      funding: { balanceUsd: 0, balanceRevision: "1" },
    }),
  );
  const call = await chat(key.rawKey);
  expect(call.response.status).toBe(402);
  expect((await call.response.json()) as unknown).toEqual({
    error: {
      message:
        "Plan allowance is used up for this period. Nothing is purchased automatically.",
      type: "insufficient_quota",
      code: "allowance_exhausted",
      resetsAt,
    },
  });
  expect(providerCalls).toBe(0);
  expect(call.beforeResponse.gateCalls).toBe(0);
  expect(call.beforeResponse.primary).toBe(0);
});

test("an entry with no credit is refused with insufficient_credits", async () => {
  const key = newKey();
  await seedEntry(
    key,
    snapshot({
      balance: { balanceUsd: 0, balanceAt: Date.now(), balanceRevision: "1" },
    }),
  );
  const call = await chat(key.rawKey);
  expect(call.response.status).toBe(402);
  expect((await call.response.json()) as unknown).toMatchObject({
    error: { type: "insufficient_quota", code: "insufficient_credits" },
  });
  expect(providerCalls).toBe(0);
  expect(call.beforeResponse.gateCalls).toBe(0);
  expect(call.beforeResponse.primary).toBe(0);
});

test("a revoked key's rewritten entry is refused with 401 from the one cache read", async () => {
  const key = newKey();
  const written = await authCache.writeInferenceApiKeyAuthRejection(
    key.keyHash,
    "rejected",
    401,
    "credential_inactive",
  );
  expect(written.kind).toBe("written");
  await warmReadonlyInference(() => chat(key.rawKey));
  const call = await chat(key.rawKey);
  expect(call.response.status).toBe(401);
  expect(providerCalls).toBe(0);
  expect(call.beforeResponse).toEqual({
    cacheReads: 1,
    gateCalls: 0,
    primary: 0,
  });
});

test("an expired key is refused with 401 from the entry's own expiry", async () => {
  const key = newKey();
  await seedEntry(key, snapshot(), { apiKeyExpiresAt: Date.now() - 1_000 });
  const call = await chat(key.rawKey);
  expect(call.response.status).toBe(401);
  expect(providerCalls).toBe(0);
  expect(call.beforeResponse.gateCalls).toBe(0);
  expect(call.beforeResponse.primary).toBe(0);
});

test("stale standing refuses paid inference even with a live credential and Redis TTL", async () => {
  const key = newKey();
  await seedEntry(key, snapshot());
  const projection = chatProjectionKey(key.rawKey);
  const grant = JSON.parse((await redisClient.get(projection))!);
  for (const checkedAt of [
    undefined,
    Date.now() - 60_000,
    Date.now() + 600_000,
  ]) {
    await redisClient.set(
      projection,
      JSON.stringify({ ...grant, checkedAt }),
      "EX",
      3600,
    );
    const call = await chat(key.rawKey);
    expect(call.response.status).toBe(503);
    expect(call.beforeResponse).toEqual({
      cacheReads: 1,
      gateCalls: 0,
      primary: 0,
    });
    expect(providerCalls).toBe(0);
    await finish(call);
  }
});

test("an entry with less credit than the request's estimate is refused before the provider", async () => {
  const key = newKey();
  // The request is estimated at $0.01; the entry holds half of that.
  await seedEntry(
    key,
    snapshot({
      balance: {
        balanceUsd: 0.005,
        balanceAt: Date.now(),
        balanceRevision: "1",
      },
    }),
  );
  const call = await chat(key.rawKey);
  expect(call.response.status).toBe(402);
  expect((await call.response.json()) as unknown).toMatchObject({
    error: { type: "insufficient_quota", code: "insufficient_credits" },
  });
  expect(providerCalls).toBe(0);
  expect(call.beforeResponse).toEqual({
    cacheReads: 1,
    gateCalls: 0,
    primary: 0,
  });
});

for (const stream of [true, false]) {
  test(`a ${stream ? "streamed" : "buffered"} request whose settlement empties the balance rewrites its cached entry, and the next request is refused from it`, async () => {
    const key = newKey();
    await seedPrimaryKey(key);
    await seedEntry(key, snapshot());
    debitedBalanceUsd = 0;
    const call = await chat(key.rawKey, stream);
    expect(call.response.status).toBe(200);
    expect(call.beforeProvider).toEqual({
      cacheReads: 1,
      gateCalls: 0,
      primary: 0,
    });
    await finish(call);
    // The rewrite read the primary; it ran only after the response.
    expect(counts.primary).toBeGreaterThan(0);
    // The entry itself now carries the primary's state: no credit left.
    expect(
      JSON.parse(
        (await redisClient.get(chatProjectionKey(key.rawKey))) ?? "null",
      )?.ctx,
    ).toMatchObject({
      orgId: ORG,
      apiKeyId: key.id,
      keyHash: key.keyHash,
      admission: { billingHold: false, balance: { balanceUsd: 0 } },
    });

    // The next request, in an isolate with no memory of the first, is
    // refused from its single read of that entry.
    snapshots.resetInferenceAdmissionMemoryCacheForTests();
    authContext.__clearInferenceApiKeyHydrations();
    providerCalls = 0;
    const next = await chat(key.rawKey, stream);
    expect(next.response.status).toBe(402);
    expect((await next.response.json()) as unknown).toMatchObject({
      error: { type: "insufficient_quota", code: "insufficient_credits" },
    });
    expect(providerCalls).toBe(0);
    expect(next.beforeResponse).toEqual({
      cacheReads: 1,
      gateCalls: 0,
      primary: 0,
    });
  });
}

const AUTH_AND_RATE = { cacheReads: 1, gateCalls: 2, primary: 0 };
const AUTH_RATE_AND_LEASE = { cacheReads: 1, gateCalls: 3, primary: 0 };

const embed = (rawKey: string) =>
  route("embeddings", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "text-embedding-3-small", input: "hello" }),
  });

test("a warm embeddings request reaches the provider after cached auth and durable admission", async () => {
  const key = newKey();
  await seedEntry(key, snapshot());
  const call = await embed(key.rawKey);
  expect(call.response.status).toBe(200);
  expect(providerCalls).toBe(1);
  expect(call.beforeProvider).toEqual(AUTH_RATE_AND_LEASE);
  await finish(call);
});

test("embeddings refuse with the same funding codes as chat", async () => {
  const resetsAt = "2030-01-01T00:00:00.000Z";
  const base = snapshot();
  const refusals: Array<[Partial<Snapshot>, Record<string, unknown>]> = [
    [{ billingHold: true }, { code: "billing_hold_active" }],
    [
      {
        authority: { ...base.authority, effectiveUntil: resetsAt },
        subscriptionFunded: true,
        funding: { balanceUsd: 0, balanceRevision: "1" },
      },
      { code: "allowance_exhausted", resetsAt },
    ],
    [
      {
        balance: { balanceUsd: 0, balanceAt: Date.now(), balanceRevision: "1" },
      },
      { code: "insufficient_credits" },
    ],
  ];
  for (const [state, refusal] of refusals) {
    const key = newKey();
    await seedEntry(key, snapshot(state));
    const call = await embed(key.rawKey);
    expect(call.response.status).toBe(402);
    expect((await call.response.json()) as unknown).toMatchObject({
      error: { type: "insufficient_quota", ...refusal },
    });
    expect(providerCalls).toBe(0);
    expect(call.beforeResponse).toEqual(AUTH_AND_RATE);
    await finish(call);
  }
});

const speechParagraph =
  "The first sentence is spoken. The second one follows it.";
const speak = (
  rawKey: string,
  text = speechParagraph,
  name: "tts" | "legacyTts" = "tts",
  idempotencyKey?: string,
  synthesis?: { voiceId: string; modelId: string },
) =>
  route(name, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: JSON.stringify({ text, ...synthesis }),
  });

async function fundedSpeechKey() {
  const key = newKey();
  const org = crypto.randomUUID(),
    user = crypto.randomUUID();
  const db = getPgliteClientForTests();
  await db.query(
    "INSERT INTO organizations(id,credit_balance,balance_revision,balance_decrease_revision,settings,is_active,auto_top_up_enabled,account_lifecycle_state) VALUES ($1,10,1,0,'{}',true,false,'active')",
    [org],
  );
  await db.query(
    "INSERT INTO users(id,organization_id,is_active,steward_user_id,role) VALUES ($1,$2,true,$3,'owner')",
    [user, org, `speech-${user}`],
  );
  await seedPrimaryKey(key, org, user);
  return key;
}

test("funded OpenRouter text pins the priced upstream while its receipt settles after delivery", async () => {
  const previous = process.env.OPENROUTER_API_KEY;
  const previousBase = process.env.OPENROUTER_BASE_URL;
  process.env.OPENROUTER_API_KEY = "openrouter-key-for-single-store-call-test";
  try {
    const key = await fundedSpeechKey();
    const invoke = () =>
      chat(key.rawKey, false, "qwen/qwen3.5-27b", { max_tokens: 64 });
    await warmReadonlyInference(invoke);
    const call = await invoke();
    expect(call.response.status).toBe(200);
    expect(await call.response.json()).toMatchObject({
      choices: [{ message: { content: "hi" } }],
    });
    expect([call.beforeProvider, call.beforeResponse]).toEqual([
      speechRead,
      speechRead,
    ]);
    expect(routedPreference).toMatchObject({
      only: ["qualified-supplier/standard"],
      allow_fallbacks: false,
      require_parameters: true,
      max_price: { prompt: 1, completion: 5, request: 0, image: 0, audio: 0 },
    });
    await finish(call);
    expect(pricingWhileServing).toEqual([false]);
    process.env.OPENROUTER_BASE_URL = "https://api.openai.com/v1";
    const unpriced = await invoke();
    expect(unpriced.response.ok).toBe(false);
    expect(unpriced.beforeProvider).toBeUndefined();
    await finish(unpriced);
  } finally {
    if (previousBase === undefined) delete process.env.OPENROUTER_BASE_URL;
    else process.env.OPENROUTER_BASE_URL = previousBase;
    if (previous === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previous;
  }
});

test("a dedicated hosted inference cache leaves the ordinary account cache isolated", async () => {
  const { inferenceStoreClient } = await import(
    "@elizaos/cloud-shared/lib/cache/readonly-inference-store"
  );
  const config = {
    ...inferenceRedis.bindings,
    KV_REST_API_URL: "http://127.0.0.1:1",
    ELIZA_V3_INFERENCE_REDIS_URL: inferenceRedis.bindings.KV_REST_API_URL,
    ELIZA_V3_INFERENCE_REDIS_TOKEN: inferenceRedis.bindings.KV_REST_API_TOKEN,
  };
  await runWithCloudBindingsAsync(config, async () => {
    expect(await inferenceStoreClient().evalRo("return 1", [], [])).toBe(1);
  });
  await runWithCloudBindingsAsync(
    { ...config, ELIZA_V3_INFERENCE_REDIS_TOKEN: "" },
    async () => {
      expect(() => inferenceStoreClient()).toThrow("Dedicated inference Redis");
    },
  );
});

const speechRead = { cacheReads: 1, gateCalls: 0, primary: 0 };

/** A real permit expires at the UTC minute boundary even between two fixture HTTP calls. */
async function usePreparedSpeech(
  provider: string,
  invoke: () => Promise<Call>,
) {
  const ready = issuedSpeechPermits.findLast((p) => p.provider === provider);
  const call = await invoke();
  if (call.response.status !== 503 || !ready || ready.endsAt > Date.now())
    return call;
  expect(call.beforeProvider).toBeUndefined();
  expect(call.beforeResponse).toEqual(speechRead);
  await finish(call);
  return invoke();
}

test("canonical and legacy text-to-speech deliver first and final audio while accounting is held", async () => {
  const key = await fundedSpeechKey();
  await warmReadonlyInference(() => speak(key.rawKey));
  const capacity = await speak(key.rawKey);
  expect(capacity.response.status).toBe(503);
  expect(capacity.beforeProvider).toBeUndefined();
  expect(capacity.beforeResponse).toEqual(speechRead);
  await finish(capacity);
  const idempotencyKey = crypto.randomUUID();
  for (const path of ["tts", "legacyTts"] as const) {
    const tail = Promise.withResolvers<void>();
    cartesiaAudio = () =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.of(0xff, 0xfb));
        },
        async pull(controller) {
          await tail.promise;
          controller.enqueue(Uint8Array.of(0x90, 0x00));
          controller.close();
        },
      });
    const call = await speak(key.rawKey, undefined, path, idempotencyKey);
    try {
      expect(call.response.status).toBe(200);
      expect(call.beforeProvider).toEqual(speechRead);
      const reader = call.response.body!.getReader();
      expect((await reader.read()).value).toEqual(Uint8Array.of(0xff, 0xfb));
      expect(firstLineLookupsAtProvider).toBe(0);
      expect(counts).toEqual(speechRead);
      tail.resolve();
      expect((await reader.read()).value).toEqual(Uint8Array.of(0x90, 0x00));
      expect((await reader.read()).done).toBe(true);
    } finally {
      tail.resolve();
      await finish(call);
    }
  }
});

test("custom ElevenLabs speech uses authenticated private voice terms and refuses an unbounded library multiplier", async () => {
  const key = await fundedSpeechKey();
  const callVoice = (voiceId: string) =>
    speak(key.rawKey, undefined, "tts", undefined, {
      voiceId,
      modelId: "eleven_multilingual_v2",
    });
  const start = voiceMetadataLookups.length;
  const settled = confirmedSupplierCosts.length;
  await warmReadonlyInference(() => callVoice(ownVoice));
  expect(voiceMetadataLookups.slice(start)).toEqual([
    { id: ownVoice, bodyOpen: false },
  ]);
  const tail = Promise.withResolvers<void>();
  cartesiaAudio = () =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(0xff, 0xfb));
      },
      async pull(controller) {
        await tail.promise;
        controller.enqueue(Uint8Array.of(0x90, 0x00));
        controller.close();
      },
    });
  gateHeld = true;
  const owned = await usePreparedSpeech("elevenlabs", () =>
    callVoice(ownVoice),
  );
  expect(
    owned.response.status,
    owned.response.ok ? undefined : await owned.response.clone().text(),
  ).toBe(200);
  expect(providerDestination).toBe("api.elevenlabs.io");
  expect(owned.beforeProvider).toEqual(speechRead);
  const reader = owned.response.body!.getReader();
  try {
    expect((await reader.read()).value).toEqual(Uint8Array.of(0xff, 0xfb));
    expect(counts).toEqual(speechRead);
    tail.resolve();
    expect((await reader.read()).value).toEqual(Uint8Array.of(0x90, 0x00));
    expect(counts).toEqual(speechRead);
    expect((await reader.read()).done).toBe(true);
  } finally {
    tail.resolve();
    await finish(owned);
  }
  expect(confirmedSupplierCosts.slice(settled)).toEqual([52 * 300]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const shared = await callVoice(libraryVoice);
    expect(shared.response.status).toBe(503);
    expect(shared.beforeProvider).toBeUndefined();
    expect(shared.beforeResponse).toEqual(speechRead);
    await finish(shared);
  }
  expect(voiceMetadataLookups.slice(start)).toEqual([
    { id: ownVoice, bodyOpen: false },
    { id: libraryVoice, bodyOpen: false },
  ]);
});

test("a warm short utterance shares the auth read and preserves free first-line replay", async () => {
  const key = await fundedSpeechKey();
  await warmReadonlyInference(() => speak(key.rawKey));
  const capacity = await speak(key.rawKey);
  expect(capacity.response.status).toBe(503);
  expect(capacity.beforeProvider).toBeUndefined();
  expect(capacity.beforeResponse).toEqual(speechRead);
  await finish(capacity);
  const before = providerCalls;
  const miss = await speak(key.rawKey, "Got it.");
  expect(miss.response.status).toBe(200);
  expect(miss.beforeProvider).toEqual(speechRead);
  expect(firstLineLookupsAtProvider).toBe(0);
  expect(Array.from(new Uint8Array(await miss.response.arrayBuffer()))).toEqual(
    [0xff, 0xfb, 0x90, 0],
  );
  await finish(miss);
  const hit = await speak(key.rawKey, "Got it.", "legacyTts");
  expect(hit.response.status).toBe(200);
  expect(hit.response.headers.get("x-tts-cache")).toBe("hit; first-sentence");
  expect(hit.beforeResponse).toEqual(speechRead);
  expect(Array.from(new Uint8Array(await hit.response.arrayBuffer()))).toEqual([
    0xff, 0xfb, 0x90, 0,
  ]);
  expect(providerCalls - before).toBe(1);
  await finish(hit);
  const { firstSentenceSnip, FIRST_SENTENCE_SNIP_VERSION } = await import(
    "@elizaos/voice"
  );
  const { resolveCartesiaVoiceId } = await import(
    "../v1/voice/tts/provider-selection"
  );
  const { CARTESIA_SONIC_MODEL_ID } = await import(
    "@elizaos/cloud-shared/lib/services/cartesia-sonic-tts"
  );
  const { fingerprintCloudVoiceSettings, getCloudFirstLineCacheService } =
    await import("@elizaos/cloud-shared/lib/services/tts-first-line-cache");
  const voice = resolveCartesiaVoiceId({});
  const original = firstSentenceSnip("I see.")!;
  const bytes = Uint8Array.of(0xff, 0xfb, 0x21, 0x09);
  expect(
    await getCloudFirstLineCacheService().put({
      algoVersion: FIRST_SENTENCE_SNIP_VERSION,
      provider: "cartesia",
      voiceId: voice,
      voiceRevision: `cartesia:${voice}:${CARTESIA_SONIC_MODEL_ID}:mp3_44100_128`,
      sampleRate: 44100,
      codec: "mp3",
      voiceSettingsFingerprint: fingerprintCloudVoiceSettings({
        outputFormat: "mp3_44100_128",
      }),
      scope: "global",
      normalizedText: original.normalized,
      rawText: original.raw,
      wordCount: original.wordCount,
      bytes,
      contentType: "audio/mpeg",
      durationMs: 0,
    }),
  ).toBe(true);
  const limited = newKey();
  await seedPrimaryKey(limited);
  const db = getPgliteClientForTests();
  const dispute = crypto.randomUUID();
  await db.query(
    "INSERT INTO organization_payment_reversal_holds(organization_id,reason,stripe_dispute_id) VALUES ($1,'chargeback_lost',$2)",
    [ORG, dispute],
  );
  try {
    await warmReadonlyInference(() => speak(limited.rawKey));
    const cold = await speak(limited.rawKey, original.raw);
    expect(cold.response.status).toBe(503);
    expect(cold.beforeProvider).toBeUndefined();
    expect(cold.beforeResponse).toEqual(speechRead);
    await finish(cold);
    const free = await speak(limited.rawKey, original.raw, "legacyTts");
    expect(free.response.status).toBe(200);
    expect(free.beforeProvider).toBeUndefined();
    expect(free.beforeResponse).toEqual(speechRead);
    expect(new Uint8Array(await free.response.arrayBuffer())).toEqual(bytes);
    await finish(free);
  } finally {
    await db.query(
      "DELETE FROM organization_payment_reversal_holds WHERE stripe_dispute_id=$1",
      [dispute],
    );
  }
});

test("text-to-speech refuses an exhausted allowance in the shape clients parse", async () => {
  const key = newKey();
  const subscriber = "61000000-0000-4000-8000-000000000001";
  const subscription = "62000000-0000-4000-8000-000000000001";
  const user = crypto.randomUUID();
  const db = getPgliteClientForTests();
  const start = new Date(Date.now() - 86400000);
  const end = new Date(Date.now() + 86400000);
  await db.query(
    "INSERT INTO users(id,organization_id,is_active,role) VALUES ($1,$2,true,'owner')",
    [user, subscriber],
  );
  await seedPrimaryKey(key, subscriber, user);
  await db.query("UPDATE organizations SET credit_balance=0 WHERE id=$1", [
    subscriber,
  ]);
  await db.query(
    "UPDATE billing_subscriptions SET current_period_start=$1,current_period_end=$2,lifecycle_revision=2 WHERE id=$3",
    [start, end, subscription],
  );
  await db.query(
    `INSERT INTO billing_subscription_revisions(organization_id,subscription_id,revision,source,
       provider_environment,stripe_customer_id,stripe_subscription_id,stripe_subscription_item_id,
       plan_key,catalog_version,status,current_period_start,current_period_end,cancel_at_period_end,provider_object_digest)
     SELECT organization_id,id,2,'webhook',provider_environment,stripe_customer_id,stripe_subscription_id,
       stripe_subscription_item_id,plan_key,catalog_version,status,$1,$2,false,provider_object_digest
       FROM billing_subscriptions WHERE id=$3`,
    [start, end, subscription],
  );
  await db.query(
    `INSERT INTO subscription_allowance_periods(organization_id,subscription_id,subscription_revision,
       provider_environment,stripe_invoice_id,plan_key,catalog_version,period_start,period_end,
       expires_at,granted_amount,available_amount,settled_amount)
     SELECT organization_id,id,2,provider_environment,'in_exhaustedspeechperiod',plan_key,catalog_version,
       $1,$2,$2,1,0,1 FROM billing_subscriptions WHERE id=$3`,
    [start, end, subscription],
  );
  const { subscriptionEntitlementsRepository } = await import(
    "@elizaos/cloud-shared/db/repositories/subscription-entitlements"
  );
  await subscriptionEntitlementsRepository.rebuild({
    organizationId: subscriber,
    sourceSubscriptionId: subscription,
    sourceSubscriptionRevision: 2,
    expectedProjectionRevision: 1,
  });
  await warmReadonlyInference(() => speak(key.rawKey));
  const { loadInferenceAdmissionSnapshot } = await import(
    "@elizaos/cloud-shared/lib/services/inference-admission-snapshot"
  );
  const reset = (await loadInferenceAdmissionSnapshot(subscriber)).authority
    .effectiveUntil;
  expect(Date.parse(reset ?? "")).toBeGreaterThanOrEqual(end.getTime());
  const quote = await flatPricing.calculateTTSCostFromCatalog({
    model: "elevenlabs/eleven_flash_v2_5",
    characterCount: speechParagraph.length,
  });
  const call = await speak(key.rawKey);
  expect(call.response.status).toBe(402);
  expect(await call.response.json()).toMatchObject({
    error: {
      type: "insufficient_quota",
      code: "allowance_exhausted",
      resetsAt: reset,
    },
    required: quote.totalCost,
  });
  expect(call.beforeProvider).toBeUndefined();
  expect(call.beforeResponse).toEqual(speechRead);
  await finish(call);
});

const transcribe = (
  rawKey: string,
  name: "stt" | "legacyStt" = "stt",
  recording = wavFile(),
  provider?: "cartesia",
) => {
  const form = new FormData();
  form.set("audio", recording);
  if (provider) form.set("provider", provider);
  return route(name, {
    method: "POST",
    headers: { Authorization: `Bearer ${rawKey}` },
    body: form,
  });
};

test("canonical and legacy speech-to-text deliver the complete transcript while accounting is held", async () => {
  const key = await fundedSpeechKey();
  await warmReadonlyInference(() => transcribe(key.rawKey));
  const capacity = await transcribe(key.rawKey);
  expect(capacity.response.status).toBe(503);
  expect(capacity.beforeProvider).toBeUndefined();
  expect(capacity.beforeResponse).toEqual(speechRead);
  await finish(capacity);
  for (const path of ["stt", "legacyStt"] as const) {
    const call = await transcribe(key.rawKey, path);
    expect(call.response.status).toBe(200);
    expect(call.beforeProvider).toEqual(speechRead);
    expect(await call.response.json()).toMatchObject({ transcript: "hello" });
    await finish(call);
  }
});

test("Cartesia batch transcription reserves for delivered PCM and refuses inconsistent recording headers", async () => {
  const key = await fundedSpeechKey();
  const recording = wavFile();
  const callRecording = (file: File) =>
    transcribe(key.rawKey, "legacyStt", file, "cartesia");
  const before = issuedSpeechPermits.length;
  await warmReadonlyInference(() => callRecording(recording));
  expect(issuedSpeechPermits.slice(before)).toEqual([
    { provider: "cartesia", maximumMicros: 330, endsAt: expect.any(Number) },
  ]);
  const call = await usePreparedSpeech("cartesia", () =>
    callRecording(recording),
  );
  expect(call.response.status).toBe(200);
  expect(call.beforeProvider).toEqual(speechRead);
  expect(await call.response.json()).toMatchObject({ transcript: "hello" });
  expect(await cartesiaRecording?.arrayBuffer()).toEqual(
    await recording.arrayBuffer(),
  );
  await finish(call);
  const opus = new File(
    [
      Buffer.from(
        "T2dnUwACAAAAAAAAAAB9/1QyAAAAADDJH1MBE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAH3/VDIBAAAAan2CxAE8T3B1c1RhZ3MMAAAATGF2ZjYzLjEuMTAxAQAAABwAAABlbmNvZGVyPUxhdmM2My4xLjEwMSBsaWJvcHVzT2dnUwAEuBcAAAAAAAB9/1QyAgAAAOPa5XQHAwMDAwMDA/j//vj//vj//vj//vj//vj//vj//g==",
        "base64",
      ),
    ],
    "voice.ogg",
    { type: "audio/ogg" },
  );
  const compressed = await usePreparedSpeech("cartesia", () =>
    callRecording(opus),
  );
  expect(compressed.response.status).toBe(200);
  expect(compressed.beforeProvider).toEqual(speechRead);
  expect(await compressed.response.json()).toMatchObject({
    transcript: "hello",
  });
  expect(await cartesiaRecording?.arrayBuffer()).toEqual(
    await opus.arrayBuffer(),
  );
  await finish(compressed);
  const incomplete = await opus.arrayBuffer();
  const truncated = await callRecording(
    new File([incomplete.slice(0, -1)], "voice.ogg", { type: "audio/ogg" }),
  );
  expect(truncated.response.status).toBe(503);
  expect(truncated.beforeProvider).toBeUndefined();
  await finish(truncated);
  const forged = await recording.arrayBuffer();
  new DataView(forged).setUint32(28, 1, true);
  const invalid = await callRecording(
    new File([forged], "speech.wav", { type: "audio/wav" }),
  );
  expect(invalid.response.status).toBe(503);
  expect(invalid.beforeProvider).toBeUndefined();
  expect(invalid.beforeResponse).toEqual(speechRead);
  await finish(invalid);
});

test("speech-to-text refuses a billing hold in the shape clients parse", async () => {
  const key = newKey();
  await seedPrimaryKey(key);
  const dispute = crypto.randomUUID();
  const db = getPgliteClientForTests();
  await db.query(
    "INSERT INTO organization_payment_reversal_holds(organization_id,reason,stripe_dispute_id) VALUES ($1,'chargeback_lost',$2)",
    [ORG, dispute],
  );
  try {
    await warmReadonlyInference(() => transcribe(key.rawKey));
    const call = await transcribe(key.rawKey);
    expect(call.response.status).toBe(402);
    expect(await call.response.json()).toMatchObject({
      error: { type: "insufficient_quota", code: "billing_hold_active" },
    });
    expect(call.beforeProvider).toBeUndefined();
    expect(call.beforeResponse).toEqual(speechRead);
    await finish(call);
  } finally {
    await db.query(
      "DELETE FROM organization_payment_reversal_holds WHERE stripe_dispute_id=$1",
      [dispute],
    );
  }
});

test("the warm-up route checks durable credential standing without a primary read", async () => {
  const key = newKey();
  await seedEntry(key, snapshot());
  const call = await route("warm", {
    method: "POST",
    headers: { Authorization: `Bearer ${key.rawKey}` },
  });
  expect(call.response.status).toBe(202);
  expect(call.beforeResponse).toEqual(AUTH_AND_RATE);
  await finish(call);
  // Its gate publication ran, after the response.
  expect(counts.gateCalls).toBeGreaterThan(0);
});

for (const denial of ["underfunded", "unavailable"] as const) {
  test(`a ${denial} background funding gate leaves an already admitted provider response intact`, async () => {
    const key = newKey();
    await seedEntry(key, snapshot());
    gateReply = (path) =>
      path.startsWith("/lease-dispatched")
        ? new Response(null, { status: denial === "underfunded" ? 402 : 503 })
        : undefined;
    const call = await chat(key.rawKey);
    expect(call.response.status).toBe(200);
    expect(call.beforeProvider).toEqual({
      cacheReads: 1,
      gateCalls: 0,
      primary: 0,
    });
    expect(await call.response.text()).toContain("[DONE]");
    await finish(call);
  });
}
test("a private provider credential belongs to its organization and is used without a customer debit", async () => {
  const key = await fundedSpeechKey();
  const db = getPgliteClientForTests();
  const identity = await db.query<{ organization_id: string; user_id: string }>(
    "SELECT organization_id,user_id FROM api_keys WHERE id=$1",
    [key.id],
  );
  const owner = identity.rows[0]!;
  const { secretsService } = await import(
    "../../shared/src/lib/services/secrets/secrets"
  );
  const secret = await secretsService.create(
    {
      organizationId: owner.organization_id,
      name: "team_openai_fixture",
      value: "private-openai-inference-fixture",
      provider: "openai",
      createdBy: owner.user_id,
    },
    { actorType: "system", actorId: owner.user_id, source: "test" },
  );
  await db.query(
    "INSERT INTO pooled_credentials(organization_id,provider,secret_id,label,key_last4,contributed_by) VALUES($1,'openai-api',$2,'Private OpenAI','ture',$3)",
    [owner.organization_id, secret.id, owner.user_id],
  );
  await warmReadonlyInference(() =>
    chat(key.rawKey, true, "openai/gpt-5-mini"),
  );
  await db.query("UPDATE organizations SET credit_balance=0 WHERE id=$1", [
    owner.organization_id,
  ]);
  try {
    for (const stream of [true, false]) {
      providerCalls = 0;
      const call = await chat(key.rawKey, stream, "openai/gpt-5-mini");
      expect(call.response.status).toBe(200);
      expect(call.beforeResponse).toEqual({
        cacheReads: 1,
        gateCalls: 0,
        primary: 0,
      });
      expect(await call.response.text()).toContain("hi");
      expect(atProvider).toEqual({ cacheReads: 1, gateCalls: 0, primary: 0 });
      expect({ host: providerDestination, model: providerModel }).toEqual({
        host: "api.openai.com",
        model: "gpt-5-mini",
      });
      await finish(call);
      expect(providerCalls).toBe(1);
      // The team's own credential made the provider call.
      expect(providerAuthorization).toBe(
        "Bearer private-openai-inference-fixture",
      );
      // No organization funding lease exists for this lane.
      expect(gatePaths.some((path) => path.startsWith("/lease"))).toBe(false);
    }
    const projection = chatProjectionKey(key.rawKey, "openai-api");
    const initial = await redisClient.get(projection);
    expect(initial).toBeTruthy();
    expect(initial).not.toContain("private-openai-inference-fixture");
    const selected = JSON.parse(initial!).poolCredentialId;
    expect(typeof selected).toBe("string");
    await db.exec(
      "ALTER TABLE pooled_credentials RENAME TO temporarily_unavailable_pool",
    );
    try {
      const duringOutage = await chat(key.rawKey, true, "openai/gpt-5-mini");
      expect(duringOutage.response.status).toBe(200);
      expect(await duringOutage.response.text()).toContain("hi");
      await finish(duringOutage);
      expect(providerAuthorization).toBe(
        "Bearer private-openai-inference-fixture",
      );
      expect(
        JSON.parse((await redisClient.get(projection))!).poolCredentialId,
      ).toEqual(selected);
      const ttl = await redisClient.ttl(projection);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60);
    } finally {
      await db.exec(
        "ALTER TABLE temporarily_unavailable_pool RENAME TO pooled_credentials",
      );
    }
    const balance = await db.query<{ credit_balance: string }>(
      "SELECT credit_balance FROM organizations WHERE id=$1",
      [owner.organization_id],
    );
    expect(Number(balance.rows[0]?.credit_balance)).toBe(0);
  } finally {
    teamPool.getTeamPoolRegistry().invalidate(owner.organization_id);
  }
});

const AGED = 120_000;

for (const [reason, status] of [
  ["credential_revoked", 401],
  ["subject_moderation_disabled", 403],
] as const) {
  test(`a background gate fence (${reason}) replaces the previously valid observation while the primary still allows the key`, async () => {
    const key = newKey();
    await seedPrimaryKey(key);
    await seedEntry(key, snapshot(), { cachedAt: Date.now() - AGED });
    // Only the gate knows: a revoke that fenced the gate and then failed its
    // primary write. The key's row is still active.
    gateReply = (path) =>
      path === "/credential/check"
        ? Response.json({ allowed: false, reason }, { status: 403 })
        : undefined;
    const stale = await chat(key.rawKey);
    expect(stale.response.status).toBe(200);
    expect(stale.beforeProvider).toEqual({
      cacheReads: 1,
      gateCalls: 0,
      primary: 0,
    });
    await finish(stale);
    expect(gatePaths).toContain("/credential/check");
    expect(
      JSON.parse(
        (await redisClient.get(chatProjectionKey(key.rawKey))) ?? "null",
      ),
    ).toMatchObject({ kind: "denied", status });
    // A later request, in an isolate with no memory of the first and with the
    // fence still in place, is refused from its single read of that entry.
    authContext.__clearInferenceApiKeyHydrations();
    providerCalls = 0;
    const next = await chat(key.rawKey);
    expect(next.response.status).toBe(status);
    expect(providerCalls).toBe(0);
    expect(next.beforeResponse).toEqual({
      cacheReads: 1,
      gateCalls: 0,
      primary: 0,
    });
  });
}

/** The caller resolution of a route outside the inference hot path. */
async function resolveOrdinaryRouteCaller(rawKey: string): Promise<{
  caller?: unknown;
  error?: unknown;
  gateCallsBeforeReturn: number;
}> {
  let caller: unknown;
  let error: unknown;
  const call = await serve(async (executionCtx) => {
    const request = new Request("https://api.eliza.app/api/v1/search", {
      method: "POST",
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    const store = new Map<string, unknown>();
    // The gate is the one store this resolution may await besides the entry.
    gateHeld = false;
    try {
      caller = await requireGenerativeRouteCaller(
        {
          req: { raw: request, url: request.url },
          env: {},
          executionCtx,
          get: (name: string) => store.get(name),
          set: (name: string, value: unknown) => store.set(name, value),
        } as unknown as Parameters<typeof requireGenerativeRouteCaller>[0],
        { compatibility: "raw" },
      );
    } catch (caught) {
      error = caught;
    }
    return new Response(null);
  }, false);
  call.releaseWrites();
  return {
    caller,
    error,
    gateCallsBeforeReturn: call.beforeResponse.gateCalls,
  };
}

test("a route outside the inference hot path checks the gate's fences on a warm key and refuses a revoked one at once", async () => {
  const key = newKey();
  await seedEntry(key, snapshot());
  const allowed = await resolveOrdinaryRouteCaller(key.rawKey);
  expect(allowed.error).toBeUndefined();
  expect(allowed.caller).toMatchObject({
    apiKeyId: key.id,
    authSource: "combined_cache",
  });
  expect(allowed.gateCallsBeforeReturn).toBe(1);
  expect(gatePaths).toEqual(["/credential/check"]);

  // The key is revoked at the gate; its cached entry is still positive.
  gateReply = (path) =>
    path === "/credential/check"
      ? Response.json(
          { allowed: false, reason: "credential_revoked" },
          { status: 403 },
        )
      : undefined;
  const revoked = await resolveOrdinaryRouteCaller(key.rawKey);
  expect(revoked.caller).toBeUndefined();
  expect(revoked.error).toMatchObject({ status: 401 });
});

test("a signed-in session whose settlement empties the balance rewrites its cached decision, and the next request is refused from it", async () => {
  const SUBJECT = "subject_single_store";
  const verified = spyOn(
    stewardClient,
    "verifyStewardTokenCached",
  ).mockResolvedValue({
    userId: SUBJECT,
    issuedAt: Math.floor(Date.now() / 1000),
  } as Awaited<ReturnType<typeof stewardClient.verifyStewardTokenCached>>);
  const expiresAt = Date.now() + 3600_000;
  const sessionToken =
    "eyJhbGciOiJIUzI1NiJ9." +
    Buffer.from(
      JSON.stringify({ sub: SUBJECT, exp: Math.floor(expiresAt / 1000) }),
    ).toString("base64url") +
    ".fixture";
  const readDecision = () =>
    authCache.readInferenceSessionAuthDecision(SUBJECT);
  // A session is checked against the gate on every request, before the provider.
  gateHeld = false;
  try {
    // Seeded as stored, with credit the primary no longer has: the write
    // path would replace the snapshot with the primary's own.
    const seeded = await cache.setWithOutcome(
      CacheKeys.inference.sessionAuthContext(
        createHash("sha256").update(SUBJECT).digest("hex"),
      ),
      {
        v: authCache.INFERENCE_AUTH_CONTEXT_VERSION,
        cachedAt: Date.now(),
        userId: USER,
        orgId: ORG,
        apiKeyId: null,
        stewardUserId: SUBJECT,
        admission: snapshot(),
      },
      CacheTTL.inference.authContext,
      { keyClass: "inference_auth" },
    );
    expect(seeded.kind).toBe("written");
    const prior = await readDecision();
    if (!authCache.isInferenceSessionAuthContext(prior))
      throw new Error("Missing verified test session");
    await seedChatProjection(sessionToken, prior, expiresAt);

    expect(await readDecision()).toMatchObject({
      stewardUserId: SUBJECT,
      admission: { balance: { balanceUsd: 10 } },
    });
    debitedBalanceUsd = 0;
    const call = await chat(sessionToken);
    expect(call.response.status).toBe(200);
    expect(providerCalls).toBe(1);
    await finish(call);
    // The decision itself now carries the primary's state: no credit left.
    expect(
      JSON.parse(
        (await redisClient.get(chatProjectionKey(sessionToken))) ?? "null",
      )?.ctx,
    ).toMatchObject({
      userId: USER,
      orgId: ORG,
      admission: { billingHold: false, balance: { balanceUsd: 0 } },
    });

    // Another isolate, with no memory of the first, refuses from the entry.
    snapshots.resetInferenceAdmissionMemoryCacheForTests();
    providerCalls = 0;
    const next = await chat(sessionToken);
    expect(next.response.status).toBe(402);
    expect((await next.response.json()) as unknown).toMatchObject({
      error: { type: "insufficient_quota", code: "insufficient_credits" },
    });
    expect(providerCalls).toBe(0);
    await finish(next);
  } finally {
    verified.mockRestore();
  }
});

test("public A2A and MCP chat keep private prompts out of the cache and authorize paid replies with one read", async () => {
  const app = new Hono()
    .route("/:id/a2a", (await import("../agents/[id]/a2a/route")).default)
    .route("/:id/mcp", (await import("../agents/[id]/mcp/route")).default);
  const id = crypto.randomUUID(),
    key = await fundedSpeechKey(),
    db = getPgliteClientForTests();
  await db.query(
    "INSERT INTO user_characters(id,user_id,organization_id,name,bio,system,settings,is_public,a2a_enabled,mcp_enabled) VALUES($1,$2,$3,'Agent','[]','published system prompt',$4,true,true,true)",
    [
      id,
      USER,
      ORG,
      JSON.stringify({
        anthropicThinkingBudgetTokens: 2000,
        privateVendorCredential: "never-project-this",
      }),
    ],
  );
  const model = "cerebras/qwen-3.8-27b";
  for (const protocol of ["a2a", "mcp"] as const) {
    const invoke = () =>
      serve((lifetime) =>
        app.request(
          "/" + id + "/" + protocol,
          {
            method: "POST",
            headers: {
              authorization: "Bearer " + key.rawKey,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 7,
              method: protocol === "mcp" ? "tools/call" : "chat",
              params:
                protocol === "mcp"
                  ? { name: "chat", arguments: { message: "hi", model } }
                  : { messages: [{ role: "user", content: "hi" }], model },
            }),
          },
          {},
          lifetime as unknown as ExecutionContext,
        ),
      );
    await db.query(
      "UPDATE user_characters SET is_public=true,system='published system prompt' WHERE id=$1",
      [id],
    );
    await warmReadonlyInference(invoke);
    const projection =
      inferencePrefix +
      "credential:" +
      keyHash(
        JSON.stringify(["", key.rawKey, "", "", "cerebras-api", protocol, id]),
      );
    const visible = JSON.parse((await redisClient.get(projection))!);
    expect(visible.agent).toMatchObject({
      kind: "public",
      id,
      settings: { anthropicThinkingBudgetTokens: 2000 },
      system: "published system prompt",
    });
    expect(JSON.stringify(visible)).not.toContain("never-project-this");
    await db.query(
      "UPDATE user_characters SET is_public=false,system='private system prompt' WHERE id=$1",
      [id],
    );
    const live = await invoke();
    expect(live.beforeProvider).toEqual(speechRead);
    expect(live.beforeResponse).toEqual(speechRead);
    expect(live.response.status).toBe(200);
    expect(await live.response.text()).toContain("hi");
    await finish(live);
    expect(JSON.parse((await redisClient.get(projection))!).agent).toEqual({
      kind: "private",
    });
    const calls = providerCalls,
      denied = await invoke();
    expect(denied.response.status).toBe(403);
    expect(denied.beforeResponse).toEqual(speechRead);
    expect(JSON.stringify(await denied.response.json())).not.toContain(
      "private system prompt",
    );
    expect(providerCalls).toEqual(calls);
    await finish(denied);
  }
});
