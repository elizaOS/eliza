/**
 * Runs the production admission class inside Miniflare to prove Cloudflare's
 * real Durable Object storage and request serialization preserve spend holds.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  runWithCloudBindings,
  runWithCloudBindingsAsync,
} from "@elizaos/cloud-shared/lib/runtime/cloud-bindings";
import {
  type InferenceAdmissionLease,
  type InferenceAdmissionZeroReleaseReceipt,
  markInferenceAdmissionLeaseDispatched,
  releaseInferenceAdmissionLease,
  settleInferenceAdmissionLease,
  wakeInferenceAdmissionGate,
} from "@elizaos/cloud-shared/lib/services/inference-admission-gate";
import { revokeInferenceApiKey } from "@elizaos/cloud-shared/lib/services/inference-credential-revocation";
import {
  prepareInferenceExposure,
  takeInferenceExposure,
} from "@elizaos/cloud-shared/lib/services/inference-exposure";
import {
  afterInferenceBody,
  withInferenceBody,
} from "@elizaos/cloud-shared/lib/utils/settle-off-response-path";
import { Miniflare } from "miniflare";

const ADMISSION_RUNTIME_BOUNDARY_FILTERS = {
  dbClient:
    /(?:^|[\\/])packages[\\/]cloud[\\/]shared[\\/]src[\\/]db[\\/]client\.ts$/,
  cloudBindings:
    /(?:^|[\\/])packages[\\/]cloud[\\/]shared[\\/]src[\\/]lib[\\/]runtime[\\/]cloud-bindings\.ts$/,
  admissionRecovery:
    /(?:^|[\\/])packages[\\/]cloud[\\/]shared[\\/]src[\\/]lib[\\/]services[\\/]inference-admission-recovery\.ts$/,
  logger:
    /(?:^|[\\/])packages[\\/]cloud[\\/]shared[\\/]src[\\/]lib[\\/]utils[\\/]logger\.ts$/,
} as const;

const ADMISSION_RUNTIME_BOUNDARY_PATHS = [
  {
    name: "database client",
    filter: ADMISSION_RUNTIME_BOUNDARY_FILTERS.dbClient,
    relative: "packages/cloud/shared/src/db/client.ts",
  },
  {
    name: "cloud bindings",
    filter: ADMISSION_RUNTIME_BOUNDARY_FILTERS.cloudBindings,
    relative: "packages/cloud/shared/src/lib/runtime/cloud-bindings.ts",
  },
  {
    name: "admission recovery",
    filter: ADMISSION_RUNTIME_BOUNDARY_FILTERS.admissionRecovery,
    relative:
      "packages/cloud/shared/src/lib/services/inference-admission-recovery.ts",
  },
  {
    name: "logger",
    filter: ADMISSION_RUNTIME_BOUNDARY_FILTERS.logger,
    relative: "packages/cloud/shared/src/lib/utils/logger.ts",
  },
] as const;

for (const { name, filter, relative } of ADMISSION_RUNTIME_BOUNDARY_PATHS) {
  test(`build filter matches the ${name} on POSIX and Windows only`, () => {
    expect(filter.test(`/work/eliza/${relative}`)).toBe(true);
    expect(
      filter.test(`D:\\work\\eliza\\${relative.replaceAll("/", "\\")}`),
    ).toBe(true);
    expect(filter.test(`/work/eliza-fork/${relative}.backup`)).toBe(false);
    expect(
      filter.test(
        `/work/eliza/${relative.replace("/shared/", "/shared-sibling/")}`,
      ),
    ).toBe(false);
  });
}

describe("Miniflare Durable Object integration", () => {
  let miniflare: Miniflare;
  let settings: ConstructorParameters<typeof Miniflare>[0];
  let statePath: string;

  beforeAll(async () => {
    const build = await Bun.build({
      entrypoints: [
        fileURLToPath(
          new URL(
            "../test/fixtures/inference-admission-gate-worker.ts",
            import.meta.url,
          ),
        ),
      ],
      format: "esm",
      target: "browser",
      conditions: ["worker", "browser"],
      plugins: [
        {
          name: "admission-runtime-boundaries",
          setup(build) {
            // This suite exercises admission serialization, not delegated primary
            // funding. Do not bundle its PostgreSQL/provider graph into the fixture.
            build.onLoad(
              { filter: /[\\/]inference-funded-budget-controller\.ts$/ },
              () => ({
                loader: "ts",
                contents: `export class InferenceFundedBudgetController {
                  constructor() {
                    throw new Error("delegated funding is outside this serialization test");
                  }
                }`,
              }),
            );
            build.onLoad(
              { filter: ADMISSION_RUNTIME_BOUNDARY_FILTERS.dbClient },
              () => ({
                loader: "ts",
                contents: `
              export async function runWithDbCacheAsync<T>(operation: () => Promise<T>): Promise<T> {
                return await operation();
              }
            `,
              }),
            );
            build.onLoad(
              {
                filter: ADMISSION_RUNTIME_BOUNDARY_FILTERS.cloudBindings,
              },
              () => ({
                loader: "ts",
                contents: `
                export function getCloudAwareEnv(): never {
                  throw new Error("environment policy reads are outside this serialization test");
                }
                export async function runWithCloudBindingsAsync<T>(
                  _bindings: Record<string, unknown>,
                  operation: () => Promise<T>,
                ): Promise<T> {
                  return await operation();
                }
              `,
              }),
            );
            build.onLoad(
              {
                filter: ADMISSION_RUNTIME_BOUNDARY_FILTERS.admissionRecovery,
              },
              () => ({
                loader: "ts",
                contents: `
                export async function recoverExpiredInferenceAdmissionLease(): Promise<never> {
                  throw new Error("alarm recovery is outside this serialization test");
                }
              `,
              }),
            );
            build.onLoad(
              { filter: ADMISSION_RUNTIME_BOUNDARY_FILTERS.logger },
              () => ({
                loader: "ts",
                contents: `
                export const logger = {
                  debug() {},
                  info() {},
                  warn() {},
                  error() {},
                };
              `,
              }),
            );
          },
        },
      ],
    });
    if (!build.success) {
      throw new AggregateError(
        build.logs,
        "Failed to bundle admission test Worker",
      );
    }
    const output = build.outputs[0];
    if (!output)
      throw new Error("Admission test Worker bundle was not emitted");

    statePath = await mkdtemp(join(tmpdir(), "eliza-admission-gate-"));
    settings = {
      durableObjectsPersist: statePath,
      // Match the deployed API Worker so synchronous SQLite KV is exercised
      // under the exact production compatibility contract.
      compatibilityDate: "2026-04-01",
      compatibilityFlags: ["nodejs_compat"],
      modules: true,
      script: await output.text(),
      durableObjects: {
        INFERENCE_ADMISSION_GATES: {
          className: "TestInferenceAdmissionGate",
          useSQLite: true,
        },
      },
      kvNamespaces: ["TEST_AUTH_CACHE"],
      bindings: {
        VOICE_SPEECH_RELAY_ENABLED: "true",
        PUBLIC_INFERENCE_EXPOSURE_LIMITS: JSON.stringify({
          globalMicros: 1000,
          accountMicros: 900,
          providers: { one: 700, two: 700 },
          maximumPerCallMicros: { two: { "speech-to-text": 80 } },
        }),
      },
    };
    miniflare = new Miniflare(settings);
  });

  afterAll(async () => {
    await miniflare?.dispose();
    if (statePath) await rm(statePath, { recursive: true, force: true });
  });

  async function post(
    path: string,
    body: Record<string, unknown>,
    gateName = "org-miniflare",
  ): Promise<{
    readonly status: number;
    readonly handlerMs: string | null;
    readonly enteredAt: string | null;
    readonly activatedAt: string | null;
    text(): Promise<string>;
  }> {
    const response = await miniflare.dispatchFetch(`https://gate.test${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-organization-id": "org-miniflare",
        "x-test-gate-name": gateName,
      },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      handlerMs: response.headers.get("x-eliza-gate-handler-ms"),
      enteredAt: response.headers.get("x-eliza-gate-entered-at"),
      activatedAt: response.headers.get("x-eliza-gate-activated-at"),
      text: async () => await response.text(),
    };
  }

  test("internal handler timing crosses a real Durable Object binding without changing quota", async () => {
    const gate = "rate-limit:v2:handler-timing";
    const policy = {
      endpointType: "completions",
      windowMs: 60000,
      maxRequests: 1,
    };
    const warm = await post("/rate-limit-warm", {}, gate);
    const allowed = await post("/rate-limit", policy, gate);
    const denied = await post("/rate-limit", policy, gate);
    expect(allowed.status).toBe(200);
    expect(denied.status).toBe(429);
    expect(JSON.parse(await denied.text()).allowed).toBe(false);
    for (const response of [warm, allowed, denied]) {
      expect(response.handlerMs).not.toBeNull();
      expect(Number.isFinite(Number(response.handlerMs))).toBe(true);
      expect(Number(response.handlerMs)).toBeGreaterThanOrEqual(0);
    }
  });

  test("every gate response reports entry and activation clocks for the caller's split", async () => {
    const gate = "rate-limit:v2:activation-timing";
    const sentAt = Date.now();
    const first = await post("/rate-limit-warm", {}, gate);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const secondSentAt = Date.now();
    const second = await post(
      "/rate-limit",
      { endpointType: "completions", windowMs: 60000, maxRequests: 5 },
      gate,
    );
    const invalid = await post("/settle", {}, gate);
    for (const response of [first, second, invalid]) {
      expect(response.handlerMs).not.toBeNull();
      expect(Number(response.enteredAt)).toBeGreaterThanOrEqual(sentAt);
    }
    // The first call constructed the object; later calls reuse that instance.
    expect(Number(first.activatedAt)).toBeGreaterThanOrEqual(sentAt);
    expect(second.activatedAt).toBe(first.activatedAt);
    expect(Number(second.activatedAt)).toBeLessThan(secondSentAt);
  });

  const concurrently = (
    gate: string,
    requests: Array<{ path: string; body: Record<string, unknown> }>,
  ) => Promise.all(requests.map(({ path, body }) => post(path, body, gate)));

  test("an idle wake starts only the billing gate and creates no ledger or lease", async () => {
    const organizationId = "org-miniflare-wake";
    const forwarded: Array<{ gate: string; path: string; body: unknown }> = [];
    const pending: Promise<unknown>[] = [];
    // The production client reaches the real object through this binding.
    const bindings = {
      INFERENCE_ADMISSION_GATES: {
        getByName: (gate: string) => ({
          fetch: async (request: Request) => {
            const path = new URL(request.url).pathname;
            const body = (await request.json()) as Record<string, unknown>;
            forwarded.push({ gate, path, body });
            const response = await post(path, body, gate);
            return new Response(await response.text(), {
              status: response.status,
            });
          },
        }),
      },
    };
    const requestAt = (now: number) => {
      const clock = spyOn(Date, "now").mockReturnValue(now);
      try {
        runWithCloudBindings(bindings, () =>
          wakeInferenceAdmissionGate(organizationId, {
            waitUntil: (promise) => pending.push(promise),
          }),
        );
      } finally {
        clock.mockRestore();
      }
    };
    // A burst wakes once, requests 4 s apart do not, 5 s idle wakes again.
    for (const now of [1_000, 1_100, 5_100, 9_100, 14_100]) requestAt(now);
    await Promise.all(pending);
    const wake = { gate: organizationId, path: "/rate-limit-warm", body: {} };
    expect(forwarded).toEqual([wake, wake]);

    const recovery = (requestId: string) => ({
      version: 1,
      kind: "organization",
      organizationId,
      userId: "00000000-0000-0000-0000-000000000002",
      requestId,
      model: "test-model",
      provider: "test-provider",
      billingSource: "test",
      description: "Miniflare wake test",
      accounting: { kind: "direct_debit" },
    });
    const lease = (requestId: string) => ({
      path: "/lease",
      body: {
        organizationId,
        requestId,
        balanceUsd: 10,
        balanceRevision: "1",
        estimatedCostUsd: 7,
        recovery: recovery(requestId),
      },
    });
    const cold = await post(
      "/lease",
      lease("wake-request-cold").body,
      organizationId,
    );
    expect(cold.status).toBe(503);
    expect(JSON.parse(await cold.text()).code).toBe(
      "inference_admission_gate_uninitialized",
    );

    expect(
      (
        await post(
          "/hydrate",
          { balanceUsd: 10, balanceRevision: "1" },
          organizationId,
        )
      ).status,
    ).toBe(200);
    const warm = { path: "/rate-limit-warm", body: {} };
    const [wakeA, first, wakeB, second, wakeC] = await concurrently(
      organizationId,
      [warm, lease("wake-request-a"), warm, lease("wake-request-b"), warm],
    );
    expect([wakeA, wakeB, wakeC].map(({ status }) => status)).toEqual([
      200, 200, 200,
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 402]);

    // The wake runs on the rate queue, so a busy billing queue cannot hold it.
    expect(
      (await post("/test-block-billing-queue", {}, organizationId)).status,
    ).toBe(202);
    try {
      const woke = await Promise.race([
        post("/rate-limit-warm", {}, organizationId),
        new Promise<never>((_, reject) => {
          setTimeout(
            () => reject(new Error("wake waited behind billing")),
            500,
          );
        }),
      ]);
      expect(woke.status).toBe(200);
    } finally {
      await post("/test-release-billing-queue", {}, organizationId);
    }
  }, 120_000);

  test("a failed wake never reaches the caller", async () => {
    const pending: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => pending.push(promise);
    runWithCloudBindings({}, () =>
      wakeInferenceAdmissionGate("org-miniflare-wake-unbound", { waitUntil }),
    );
    runWithCloudBindings(
      {
        INFERENCE_ADMISSION_GATES: {
          getByName: () => ({
            fetch: async () => {
              throw new Error("binding unavailable");
            },
          }),
        },
      },
      () =>
        wakeInferenceAdmissionGate("org-miniflare-wake-down", { waitUntil }),
    );
    expect(pending).toHaveLength(2);
    expect(await Promise.all(pending)).toEqual([undefined, undefined]);
  });

  test.each([
    "org-miniflare-wake-rate",
    "rate-limit:v2:org-miniflare-wake-rate",
  ])(
    "wakes neither count nor bypass concurrent rate decisions on %s",
    async (gate) => {
      const windowMs = 60_000;
      const windowStartedAt = Math.floor(Date.now() / windowMs) * windowMs;
      const operationDeadlineAt = Date.now() + 4_000;
      const decide = (operationId: string) => ({
        path: "/rate-limit",
        body: {
          endpointType: "completions",
          windowMs,
          maxRequests: 3,
          windowStartedAt,
          operationId,
          operationDeadlineAt,
        },
      });
      const responses = await concurrently(
        gate,
        Array.from({ length: 8 }, (_, index) => [
          decide(`wake-op-${index}`),
          { path: "/rate-limit-warm", body: {} },
        ]).flat(),
      );
      const decisions = responses
        .filter((_, index) => index % 2 === 0)
        .map(({ status }) => status);
      const wakes = responses
        .filter((_, index) => index % 2 === 1)
        .map(({ status }) => status);
      expect(wakes).toEqual(Array(8).fill(200));
      expect(decisions.filter((status) => status === 200)).toHaveLength(3);
      expect(decisions.filter((status) => status === 429)).toHaveLength(5);

      // A retried operation replays its receipt instead of counting again.
      const replays = await concurrently(gate, [
        decide("wake-op-0"),
        decide("wake-op-0"),
      ]);
      expect(replays.map(({ status }) => status)).toEqual([
        decisions[0],
        decisions[0],
      ]);
      const persisted = JSON.parse(
        await (await post("/test-read-legacy-rate-limits", {}, gate)).text(),
      );
      expect(persisted.completions).toMatchObject({
        windowStartedAt,
        count: 8,
      });
    },
    120_000,
  );

  // Match the cloud test lane's budget because Miniflare startup can be delayed
  // when this integration test runs alongside the rest of the batched suite.
  test("independent isolates cannot multiply the public provider exposure allowance", async () => {
    const name =
      "public-inference-exposure:v1:" + Math.floor(Date.now() / 86_400_000);
    const submit = (input: Record<string, unknown>) =>
      post("/public-inference-exposure", input, name);
    const make = (owner: string, provider: string, amount: number) => ({
      action: "issue",
      owner,
      payer: owner,
      provider,
      maximumMicros: amount,
      payerAvailableMicros: 900,
      rateClass: "chat",
      accountRpm: 90,
      credential: crypto.randomUUID(),
      credentialRpm: 10,
      validUntil: Date.now() + 59_000,
      permit: crypto.randomUUID(),
    });
    const first = make("org-a", "one", 600);
    const second = make("org-a", "one", 600);
    const attempts = await Promise.all([submit(first), submit(second)]);
    expect(attempts.map((r) => r.status).sort()).toEqual([201, 429]);
    const granted = attempts[0]!.status === 201 ? first : second;
    expect(
      (await submit({ ...granted, credential: crypto.randomUUID() })).status,
    ).toBe(409);
    expect((await submit(make("other-organization", "one", 150))).status).toBe(
      429,
    );
    expect((await submit(make("other-organization", "two", 500))).status).toBe(
      429,
    );
    const receiptId = crypto.randomUUID();
    const finish = (uncoveredMicros: number) =>
      submit({
        action: "close",
        permit: granted.permit,
        outcome: {
          kind: "confirmed",
          providerMicros: 400,
          collectedMicros: 400 - uncoveredMicros,
          settlementId: receiptId,
        },
      });
    expect((await finish(200)).status).toBe(204);
    expect((await finish(200)).status).toBe(204);
    expect((await finish(0)).status).toBe(409);
    expect((await submit(make("other-organization", "one", 501))).status).toBe(
      429,
    );
    expect((await submit(make("other-organization", "one", 500))).status).toBe(
      201,
    );
    expect((await submit(make("new-isolate", "two", 301))).status).toBe(429);
    await miniflare.dispose();
    miniflare = new Miniflare(settings);
    expect((await submit(granted)).status).toBe(409);
    expect((await submit(make("after-restart", "two", 301))).status).toBe(429);
    const { maximumMicros: _, ...configured } = make("speech-owner", "two", 1);
    const selected = {
      ...configured,
      operation: "speech-to-text",
      credentialRpm: 1,
      accountRpm: 1,
    };
    expect(
      (
        await submit({
          ...selected,
          operation: "unverified-voice",
          permit: crypto.randomUUID(),
        })
      ).status,
    ).toBe(503);
    const reserved = await submit(selected);
    expect(reserved.status).toBe(201);
    expect(JSON.parse(await reserved.text()).maximumMicros).toBe(80);
    const report = (providerMicros: number, collectedMicros: number) =>
      submit({
        action: "close",
        permit: selected.permit,
        outcome: {
          kind: "confirmed",
          providerMicros,
          collectedMicros,
          settlementId: selected.permit,
        },
      });
    expect((await report(81, 81)).status).toBe(409);
    expect((await report(8, 8)).status).toBe(204);
    const fullyBacked = make("release-after-small-collection", "two", 300);
    expect((await submit(fullyBacked)).status).toBe(201);
    expect((await submit(make("unreported-owner", "two", 1))).status).toBe(429);
    expect(
      (
        await submit({
          action: "close",
          permit: fullyBacked.permit,
          outcome: { kind: "unused" },
        })
      ).status,
    ).toBe(204);
    let writes = 0;
    const store = {
      getByName(name: string) {
        return {
          async fetch(request: Request) {
            writes++;
            const result = await post(
              "/public-inference-exposure",
              await request.json(),
              name,
            );
            return new Response(
              result.status === 204 ? null : await result.text(),
              { status: result.status },
            );
          },
        };
      },
    };
    const demand = make("ordinary-refresh", "two", 20);
    await runWithCloudBindingsAsync(
      { ENVIRONMENT: "physical-prewarm", PUBLIC_INFERENCE_EXPOSURES: store },
      async () => {
        await Promise.all([
          prepareInferenceExposure(demand),
          prepareInferenceExposure(demand),
        ]);
        await prepareInferenceExposure(demand);
        expect(writes).toBe(1);
        const pending: Promise<unknown>[] = [];
        const lifetime = {
          waitUntil(p: Promise<unknown>) {
            pending.push(p);
          },
        };
        const response = await withInferenceBody(
          lifetime,
          new AbortController().signal,
          async () => {
            const ready = takeInferenceExposure(demand, lifetime);
            ready.beforeStart();
            expect(() => ready.beforeStart()).toThrow();
            afterInferenceBody(lifetime, () =>
              ready.close({
                kind: "confirmed",
                providerUsd: 0.000002,
                collectedUsd: 0.000002,
                settlementId: crypto.randomUUID(),
              }),
            );
            return new Response("delivered");
          },
        );
        expect(writes).toBe(1);
        expect(await response.text()).toBe("delivered");
        await Promise.all(pending);
        expect(writes).toBe(3);
      },
    );
    expect(
      (
        await submit({
          ...selected,
          permit: crypto.randomUUID(),
          credential: crypto.randomUUID(),
        })
      ).status,
    ).toBe(429);
    expect(
      (
        await submit({
          ...selected,
          permit: crypto.randomUUID(),
          owner: "second-owner",
        })
      ).status,
    ).toBe(429);
    const replay = make("independent-receipt-owner", "two", 40);
    expect((await submit(replay)).status).toBe(201);
    const repeatedReceipt = {
      kind: "confirmed",
      providerMicros: 40,
      collectedMicros: 40,
      settlementId: receiptId,
    };
    expect(
      (
        await submit({
          action: "close",
          permit: replay.permit,
          outcome: repeatedReceipt,
        })
      ).status,
    ).toBe(204);
    expect(
      (await submit(make("bounded-after-replay", "two", 300))).status,
    ).toBe(429);
  });

  test("real Durable Object serialization prevents concurrent overspend", async () => {
    expect(
      (
        await post("/hydrate", {
          balanceUsd: 10,
          balanceAt: Date.now(),
          balanceRevision: "1",
        })
      ).status,
    ).toBe(200);

    const [first, second] = await Promise.all([
      post("/lease", {
        organizationId: "org-miniflare",
        requestId: "request-a",
        balanceUsd: 10,
        balanceRevision: "1",
        estimatedCostUsd: 7,
        recovery: {
          version: 1,
          kind: "organization",
          organizationId: "org-miniflare",
          userId: "00000000-0000-0000-0000-000000000002",
          requestId: "request-a",
          model: "test-model",
          provider: "test-provider",
          billingSource: "test",
          description: "Miniflare admission test",
          accounting: { kind: "direct_debit" },
        },
      }),
      post("/lease", {
        organizationId: "org-miniflare",
        requestId: "request-b",
        balanceUsd: 10,
        balanceRevision: "1",
        estimatedCostUsd: 7,
        recovery: {
          version: 1,
          kind: "organization",
          organizationId: "org-miniflare",
          userId: "00000000-0000-0000-0000-000000000002",
          requestId: "request-b",
          model: "test-model",
          provider: "test-provider",
          billingSource: "test",
          description: "Miniflare admission test",
          accounting: { kind: "direct_debit" },
        },
      }),
    ]);

    if (first.status === 400 || second.status === 400) {
      throw new Error(
        `Unexpected gate validation response: ${first.status} ${await first.text()} / ${second.status} ${await second.text()}`,
      );
    }
    expect([first.status, second.status].sort()).toEqual([200, 402]);
  }, 120_000);

  test("an app recovery lease permits an absent creator and rejects malformed creator identities", async () => {
    const gate = "org-creator-audit";
    const lease = (
      requestId: string,
      creatorUserId: unknown,
      estimatedCostUsd = 7,
    ) =>
      post(
        "/lease",
        {
          organizationId: "org-miniflare",
          requestId,
          balanceUsd: 10,
          balanceRevision: "1",
          estimatedCostUsd,
          recovery: {
            version: 1,
            kind: "app",
            organizationId: "org-miniflare",
            userId: "00000000-0000-0000-0000-000000000002",
            requestId,
            model: "test-model",
            provider: "test-provider",
            billingSource: "test",
            description: "Miniflare creator audit test",
            appId: "00000000-0000-4000-8000-000000000003",
            estimatedBaseCostUsd: estimatedCostUsd,
            appPolicy: {
              name: "Organization-owned app",
              creatorUserId,
              monetizationEnabled: false,
              reviewStatus: "approved",
              platformOffsetAmount: 0,
              purchaseSharePercentage: 0,
              inferenceMarkupPercentage: 0,
            },
          },
        },
        gate,
      );
    expect(
      (await post("/hydrate", { balanceUsd: 10, balanceRevision: "1" }, gate))
        .status,
    ).toBe(200);
    for (const [index, invalid] of [
      undefined,
      "",
      " ",
      " creator ",
      "x".repeat(257),
      1,
      {},
    ].entries()) {
      expect((await lease(`invalid-creator-${index}`, invalid)).status).toBe(
        400,
      );
    }
    expect((await lease("absent-creator", null)).status).toBe(200);
    expect((await lease("absent-creator", null)).status).toBe(200);
    // Invalid policies reserved nothing, and the valid replay reserved only once.
    expect(
      (
        await lease(
          "retained-creator",
          "00000000-0000-4000-8000-000000000004",
          3,
        )
      ).status,
    ).toBe(200);
    expect((await lease("exhausted-creator", null, 1)).status).toBe(402);
  }, 120_000);

  test("credential checks bypass a blocked billing queue on the same object", async () => {
    expect((await post("/test-block-billing-queue", {})).status).toBe(202);
    const credentialCheck = await Promise.race([
      post("/credential/check", {
        organizationId: "org-miniflare",
        kind: "api_key",
        credentialId: "00000000-0000-0000-0000-000000000104",
        userId: "00000000-0000-0000-0000-000000000204",
      }),
      new Promise<never>((_, reject) => {
        setTimeout(
          () => reject(new Error("credential check waited behind billing")),
          500,
        );
      }),
    ]);
    expect(credentialCheck.status).toBe(200);
    expect((await post("/test-release-billing-queue", {})).status).toBe(204);
  });

  test("the revocation queue preserves read-write ordering", async () => {
    const response = await post("/test-revocation-queue-order", {});
    expect(response.status).toBe(200);
    expect(JSON.parse(await response.text())).toEqual({
      order: ["first:start", "first:end", "second"],
    });
  });

  test("independent callers observe API-key revocation immediately", async () => {
    const credential = {
      organizationId: "org-miniflare",
      kind: "api_key",
      credentialId: "00000000-0000-0000-0000-000000000101",
      userId: "00000000-0000-0000-0000-000000000201",
    };
    const staleCache = await miniflare.getKVNamespace("TEST_AUTH_CACHE");
    const staleCacheKey = "inference-auth:test-stale-positive";
    const stalePositive = JSON.stringify({
      kind: "authorized",
      apiKeyId: credential.credentialId,
      userId: credential.userId,
      organizationId: credential.organizationId,
    });
    await staleCache.put(staleCacheKey, stalePositive);
    expect((await post("/credential/check", credential)).status).toBe(200);
    expect(
      (
        await post("/credential/revoke", {
          organizationId: credential.organizationId,
          kind: credential.kind,
          credentialId: credential.credentialId,
        })
      ).status,
    ).toBe(200);

    // This second dispatch models another Worker location retaining a stale
    // positive KV entry. Deliberately leave the real workerd KV value untouched
    // to model delayed delete visibility: the shared DO remains authoritative.
    expect((await staleCache.get(staleCacheKey)) as string | null).toBe(
      stalePositive,
    );
    expect((await post("/credential/check", credential)).status).toBe(403);
    expect((await staleCache.get(staleCacheKey)) as string | null).toBe(
      stalePositive,
    );
  });

  test("a mobile lifecycle fence closes active speech and denies a retained positive at another location", async () => {
    const organizationId = "org-miniflare";
    const credential = {
      kind: "api_key" as const,
      credentialId: "00000000-0000-0000-0000-000000000105",
      userId: "00000000-0000-0000-0000-000000000205",
    };
    const staleCache = await miniflare.getKVNamespace("TEST_AUTH_CACHE");
    const staleCacheKey = "inference-auth:mobile-stale-positive";
    const positive = JSON.stringify({ organizationId, ...credential });
    await staleCache.put(staleCacheKey, positive);
    const subscribed = await miniflare.dispatchFetch(
      "https://gate.test/speech/subscribe",
      {
        headers: {
          Upgrade: "websocket",
          "x-test-organization-id": organizationId,
          "X-Eliza-Speech-Identity": JSON.stringify({
            organizationId,
            credential,
            expiresAt: Date.now() + 60000,
          }),
        },
      },
    );
    expect(subscribed.status).toBe(101);
    const socket = subscribed.webSocket;
    if (!socket) throw new Error("Speech subscription socket missing");
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code)),
    );
    socket.accept();
    await runWithCloudBindings(
      {
        VOICE_SPEECH_RELAY_ENABLED: "true",
        INFERENCE_ADMISSION_GATES: {
          getByName(gate: string) {
            expect(gate).toBe(organizationId);
            return {
              async fetch(request: Request) {
                const result = await post(
                  new URL(request.url).pathname,
                  (await request.json()) as Record<string, unknown>,
                );
                return new Response(await result.text(), {
                  status: result.status,
                });
              },
            };
          },
        },
      },
      () => revokeInferenceApiKey(organizationId, credential.credentialId),
    );
    expect(
      await Promise.race([
        closed,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("Speech revocation did not close socket")),
            1000,
          ),
        ),
      ]),
    ).toBe(1008);
    expect((await staleCache.get(staleCacheKey)) as string | null).toBe(
      positive,
    );
    expect(
      (await post("/credential/check", { organizationId, ...credential }))
        .status,
    ).toBe(403);
    expect((await staleCache.get(staleCacheKey)) as string | null).toBe(
      positive,
    );
  });

  test("authorized lease checks revocation and balance in one Durable Object request", async () => {
    const organizationId = "org-miniflare-authorized-lease";
    const credential = {
      organizationId,
      kind: "api_key",
      credentialId: "00000000-0000-0000-0000-000000000106",
      userId: "00000000-0000-0000-0000-000000000206",
    };
    expect(
      (
        await post(
          "/hydrate",
          { balanceUsd: 1, balanceRevision: "1" },
          organizationId,
        )
      ).status,
    ).toBe(200);
    const leaseBody = (requestId: string) => ({
      organizationId,
      requestId,
      balanceUsd: 1,
      balanceRevision: "1",
      estimatedCostUsd: 1,
      credential,
      recovery: {
        version: 1,
        kind: "organization",
        organizationId,
        userId: credential.userId,
        requestId,
        model: "test-model",
        provider: "test-provider",
        billingSource: "test",
        description: "authorized Miniflare admission test",
        accounting: { kind: "direct_debit" },
      },
    });
    expect(
      (
        await post(
          "/lease-authorized",
          leaseBody("authorized-before-revocation"),
          organizationId,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await post(
          "/credential/revoke",
          {
            organizationId,
            kind: credential.kind,
            credentialId: credential.credentialId,
          },
          organizationId,
        )
      ).status,
    ).toBe(200);
    const denied = await post(
      "/lease-authorized",
      leaseBody("authorized-after-revocation"),
      organizationId,
    );
    expect(denied.status).toBe(403);
    expect(JSON.parse(await denied.text())).toEqual({
      allowed: false,
      reason: "credential_revoked",
    });
  });

  test("session cutoff revokes old tokens without rejecting a later login", async () => {
    const base = {
      organizationId: "org-miniflare",
      kind: "steward_session",
      userId: "00000000-0000-0000-0000-000000000202",
      stewardUserId: "steward-user-202",
    };
    expect(
      (
        await post("/session/revoke-through", {
          organizationId: base.organizationId,
          userId: base.userId,
          issuedAt: 100,
        })
      ).status,
    ).toBe(200);
    expect(
      (await post("/credential/check", { ...base, issuedAt: 100 })).status,
    ).toBe(403);
    expect(
      (await post("/credential/check", { ...base, issuedAt: 101 })).status,
    ).toBe(200);
  });

  test("revoked session bindings reject new tokens using a stale user mapping", async () => {
    const credential = {
      organizationId: "org-miniflare-session-binding",
      kind: "steward_session",
      userId: "00000000-0000-0000-0000-000000000205",
      stewardUserId: "steward-user-unlinked",
      issuedAt: 201,
    };
    expect((await post("/credential/check", credential)).status).toBe(200);
    expect(
      (
        await post("/session/set-binding-active", {
          organizationId: credential.organizationId,
          userId: credential.userId,
          stewardUserId: credential.stewardUserId,
          active: false,
        })
      ).status,
    ).toBe(200);
    const denied = await post("/credential/check", {
      ...credential,
      issuedAt: credential.issuedAt + 1,
    });
    expect(denied.status).toBe(403);
    expect(JSON.parse(await denied.text())).toEqual({
      allowed: false,
      reason: "session_binding_revoked",
    });
    await post("/session/set-binding-active", {
      organizationId: credential.organizationId,
      userId: credential.userId,
      stewardUserId: credential.stewardUserId,
      active: true,
    });
    expect((await post("/credential/check", credential)).status).toBe(200);
  });

  test("subject and organization suspension are reversible durable fences", async () => {
    const credential = {
      organizationId: "org-miniflare",
      kind: "api_key",
      credentialId: "00000000-0000-0000-0000-000000000102",
      userId: "00000000-0000-0000-0000-000000000203",
    };
    expect(
      (
        await post("/subject/set-active", {
          organizationId: credential.organizationId,
          userId: credential.userId,
          active: false,
          reason: "account",
        })
      ).status,
    ).toBe(200);
    expect((await post("/credential/check", credential)).status).toBe(403);
    await post("/subject/set-active", {
      organizationId: credential.organizationId,
      userId: credential.userId,
      active: true,
      reason: "account",
    });
    expect((await post("/credential/check", credential)).status).toBe(200);

    await post("/organization/set-active", {
      organizationId: credential.organizationId,
      active: false,
    });
    expect((await post("/credential/check", credential)).status).toBe(403);
    await post("/organization/set-active", {
      organizationId: credential.organizationId,
      active: true,
    });
    expect((await post("/credential/check", credential)).status).toBe(200);
  });

  test("a per-key rate_limit caps one key under the plan tier without limiting others", async () => {
    const gate = "rate-limit:v2:api-key-cap";
    const tier = {
      windowMs: 60_000,
      maxRequests: 10,
      windowStartedAt: Math.floor(Date.now() / 60_000) * 60_000,
    };
    const capped = { id: "key-capped", maxRequests: 2 };
    const decide = async (endpointType: string, apiKey?: typeof capped) => {
      const response = await post(
        "/rate-limit",
        { ...tier, endpointType, ...(apiKey && { apiKey }) },
        gate,
      );
      return {
        status: response.status,
        body: JSON.parse(await response.text()) as {
          allowed: boolean;
          remaining: number;
        },
      };
    };

    // The key cap counts across endpoints and is reported as the binding limit.
    expect(await decide("completions", capped)).toMatchObject({
      status: 200,
      body: { allowed: true, remaining: 1 },
    });
    expect((await decide("embeddings", capped)).status).toBe(200);
    expect(await decide("completions", capped)).toMatchObject({
      status: 429,
      body: { allowed: false, remaining: 0 },
    });
    // Another key, and a key-less caller, still get the rest of the tier.
    expect(
      (await decide("completions", { id: "key-other", maxRequests: 2 })).status,
    ).toBe(200);
    expect(await decide("completions")).toMatchObject({
      status: 200,
      body: { allowed: true },
    });
    // An invalid cap is rejected rather than ignored.
    expect(
      (
        await post(
          "/rate-limit",
          {
            ...tier,
            endpointType: "completions",
            apiKey: { id: "k", maxRequests: 0 },
          },
          gate,
        )
      ).status,
    ).toBe(400);
  });

  test("a separate rate-limit identity answers without duplicating a window across cutover", async () => {
    const windowMs = 1_000;
    const legacyWindowStartedAt = Math.floor(Date.now() / windowMs) * windowMs;
    const policy = {
      endpointType: "completions",
      windowMs,
      maxRequests: 1,
      windowStartedAt: legacyWindowStartedAt,
    };
    expect((await post("/rate-limit", policy)).status).toBe(200);
    expect((await post("/test-block-ledger", {})).status).toBe(202);

    const blockedLegacy = post("/rate-limit", policy);
    const legacyAnsweredEarly = await Promise.race([
      blockedLegacy.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 300)),
    ]);
    expect(legacyAnsweredEarly).toBe(false);

    const cutoverDelay = Math.max(
      0,
      legacyWindowStartedAt + windowMs - Date.now() + 10,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, cutoverDelay));
    const isolated = await Promise.race([
      post(
        "/rate-limit",
        {
          ...policy,
          windowStartedAt: legacyWindowStartedAt + windowMs,
        },
        "rate-limit:v2:org-miniflare",
      ),
      new Promise<never>((_, reject) => {
        setTimeout(
          () => reject(new Error("isolated rate limit waited behind ledger")),
          500,
        );
      }),
    ]);
    expect(isolated.status).toBe(200);
    expect((await blockedLegacy).status).toBe(429);
  }, 120_000);

  test("the cutover coordinator chooses the next exact fixed-window boundary", async () => {
    const response = await post(
      "/rate-limit-v2-cutover",
      { windowMs: 60_000 },
      "rate-limit:v2:cutover",
    );
    expect(response.status).toBe(200);
    const body = JSON.parse(await response.text()) as { cutoverAt: number };
    expect(body.cutoverAt % 60_000).toBe(0);
    expect(body.cutoverAt).toBeGreaterThan(Date.now());
    expect(body.cutoverAt - Date.now()).toBeLessThanOrEqual(60_000);
  }, 120_000);

  test("the active v2 rate-limit identity answers while the obsolete cutover coordinator is blocked", async () => {
    expect(
      (await post("/test-block-ledger", {}, "rate-limit:v2:cutover")).status,
    ).toBe(202);

    const blockedCutover = post(
      "/rate-limit-v2-cutover",
      { windowMs: 60_000 },
      "rate-limit:v2:cutover",
    );
    const cutoverAnsweredEarly = await Promise.race([
      blockedCutover.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 300)),
    ]);
    expect(cutoverAnsweredEarly).toBe(false);

    const isolated = await Promise.race([
      post(
        "/rate-limit",
        {
          endpointType: "completions",
          windowMs: 60_000,
          maxRequests: 1,
          windowStartedAt: Math.floor(Date.now() / 60_000) * 60_000,
        },
        "rate-limit:v2:org-miniflare-cutover-blocked",
      ),
      new Promise<never>((_, reject) => {
        setTimeout(
          () =>
            reject(
              new Error("v2 rate limit waited behind cutover coordinator"),
            ),
          500,
        );
      }),
    ]);
    expect(isolated.status).toBe(200);
    expect((await blockedCutover).status).toBe(200);
  }, 120_000);

  test("synchronous SQLite KV continues the exact async-KV quota window", async () => {
    const gateName = "rate-limit:v2:org-miniflare-sync-kv-compat";
    const windowMs = 60_000;
    const windowStartedAt = Math.floor(Date.now() / windowMs) * windowMs;
    expect(
      (
        await post(
          "/test-seed-legacy-rate-limits",
          {
            completions: {
              windowStartedAt,
              windowMs,
              maxRequests: 1,
              count: 1,
            },
          },
          gateName,
        )
      ).status,
    ).toBe(204);

    const denied = await post(
      "/rate-limit",
      {
        endpointType: "completions",
        windowMs,
        maxRequests: 1,
        windowStartedAt,
      },
      gateName,
    );
    expect(denied.status).toBe(429);

    const persisted = await post("/test-read-legacy-rate-limits", {}, gateName);
    expect(JSON.parse(await persisted.text())).toEqual({
      completions: {
        windowStartedAt,
        windowMs,
        maxRequests: 1,
        count: 2,
      },
    });
  }, 120_000);

  test("clearing one subject denial cannot clear an independent denial", async () => {
    const credential = {
      organizationId: "org-miniflare-independent-fences",
      kind: "api_key",
      credentialId: "00000000-0000-0000-0000-000000000103",
      userId: "00000000-0000-0000-0000-000000000204",
    };
    for (const reason of ["account", "moderation"]) {
      expect(
        (
          await post("/subject/set-active", {
            organizationId: credential.organizationId,
            userId: credential.userId,
            active: false,
            reason,
          })
        ).status,
      ).toBe(200);
    }

    expect((await post("/credential/check", credential)).status).toBe(403);
    expect(
      (
        await post("/subject/set-active", {
          organizationId: credential.organizationId,
          userId: credential.userId,
          active: true,
          reason: "moderation",
        })
      ).status,
    ).toBe(200);
    const stillDenied = await post("/credential/check", credential);
    expect(stillDenied.status).toBe(403);
    expect(JSON.parse(await stillDenied.text())).toEqual({
      allowed: false,
      reason: "subject_account_disabled",
    });

    await post("/subject/set-active", {
      organizationId: credential.organizationId,
      userId: credential.userId,
      active: true,
      reason: "account",
    });
    expect((await post("/credential/check", credential)).status).toBe(200);
  });

  test("subscriber funding capacity is a fenced view of the same balance revision", async () => {
    const gate = "org-funding-view";
    const lease = (
      requestId: string,
      estimatedCostUsd: number,
      snapshot: { balanceUsd: number; balanceRevision: string },
      options: {
        balanceView?: "funding";
        accounting?: "subscription_funding" | "direct_debit";
      } = { balanceView: "funding", accounting: "subscription_funding" },
    ) =>
      post(
        "/lease",
        {
          organizationId: "org-miniflare",
          requestId,
          ...snapshot,
          ...(options.balanceView && { balanceView: options.balanceView }),
          estimatedCostUsd,
          recovery: {
            version: 1,
            kind: "organization",
            organizationId: "org-miniflare",
            userId: "00000000-0000-0000-0000-000000000002",
            requestId,
            model: "test-model",
            provider: "test-provider",
            billingSource: "test",
            description: "Miniflare subscriber funding test",
            accounting: { kind: options.accounting ?? "subscription_funding" },
          },
        },
        gate,
      );

    // Purchased credit alone is $1 at revision 5.
    expect(
      (await post("/hydrate", { balanceUsd: 1, balanceRevision: "5" }, gate))
        .status,
    ).toBe(200);

    // A funding lease must carry the funding view, and only it may.
    expect(
      (
        await lease(
          "funding-no-view",
          1,
          { balanceUsd: 10, balanceRevision: "5" },
          { accounting: "subscription_funding" },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await lease(
          "credit-with-view",
          1,
          { balanceUsd: 10, balanceRevision: "5" },
          { balanceView: "funding", accounting: "direct_debit" },
        )
      ).status,
    ).toBe(400);

    // Same revision: $10 of credit plus allowance supersedes the credit view.
    expect(
      (await lease("funding-a", 7, { balanceUsd: 10, balanceRevision: "5" }))
        .status,
    ).toBe(200);
    // A late credit-only observation of that revision cannot shrink or grow
    // the funding ceiling.
    expect(
      (await post("/hydrate", { balanceUsd: 1, balanceRevision: "5" }, gate))
        .status,
    ).toBe(200);
    expect(
      (await lease("funding-b", 2, { balanceUsd: 10, balanceRevision: "5" }))
        .status,
    ).toBe(200);
    // $7 + $2 are held against $10: another $2 would overspend.
    const exhausted = await lease("funding-c", 2, {
      balanceUsd: 10,
      balanceRevision: "5",
    });
    expect(exhausted.status).toBe(402);
    expect(JSON.parse(await exhausted.text()).availableUsd).toBeCloseTo(1, 6);

    // A newer credit-only revision is adopted conservatively; the next
    // subscriber admission restores capacity at that revision.
    expect(
      (await post("/hydrate", { balanceUsd: 0, balanceRevision: "6" }, gate))
        .status,
    ).toBe(200);
    expect(
      (await lease("funding-d", 0.5, { balanceUsd: 0, balanceRevision: "5" }))
        .status,
    ).toBe(402);
    expect(
      (await lease("funding-e", 0.5, { balanceUsd: 10, balanceRevision: "6" }))
        .status,
    ).toBe(200);
  }, 120_000);

  test("snapshot admissions under a superseded policy generation fail closed at lease and dispatch", async () => {
    const gate = "org-policy-generation";
    const lease = (requestId: string, policyGeneration: string) =>
      post(
        "/lease",
        {
          organizationId: "org-miniflare",
          requestId,
          balanceUsd: 10,
          balanceRevision: "4",
          estimatedCostUsd: 1,
          policyGeneration,
          recovery: {
            version: 1,
            kind: "organization",
            organizationId: "org-miniflare",
            userId: "00000000-0000-0000-0000-000000000002",
            requestId,
            model: "test-model",
            provider: "test-provider",
            billingSource: "test",
            description: "Miniflare policy generation test",
            accounting: { kind: "direct_debit" },
          },
        },
        gate,
      );
    const staleCode = async (response: {
      status: number;
      text(): Promise<string>;
    }) => {
      expect(response.status).toBe(409);
      return JSON.parse(await response.text()).code;
    };

    // A snapshot publication carries the authoritative generation.
    expect(
      (
        await post(
          "/hydrate",
          { balanceUsd: 10, balanceRevision: "4", policyGeneration: "5" },
          gate,
        )
      ).status,
    ).toBe(200);
    expect(await staleCode(await lease("policy-old", "4"))).toBe(
      "inference_admission_policy_stale",
    );
    expect((await lease("policy-current", "5")).status).toBe(200);
    // A newer authoritative admission advances the fence for everyone else.
    expect((await lease("policy-newer", "6")).status).toBe(200);
    expect(await staleCode(await lease("policy-was-current", "5"))).toBe(
      "inference_admission_policy_stale",
    );
    // An out-of-order older publication cannot roll the fence back.
    expect(
      (
        await post(
          "/hydrate",
          { balanceUsd: 10, balanceRevision: "4", policyGeneration: "3" },
          gate,
        )
      ).status,
    ).toBe(200);
    expect(await staleCode(await lease("policy-rollback", "5"))).toBe(
      "inference_admission_policy_stale",
    );

    // A lease taken at generation 6 cannot dispatch once 7 is published.
    expect(
      (
        await post(
          "/hydrate",
          { balanceUsd: 10, balanceRevision: "4", policyGeneration: "7" },
          gate,
        )
      ).status,
    ).toBe(200);
    expect(
      await staleCode(
        await post(
          "/dispatch",
          {
            requestId: "policy-newer",
            preProviderCancellationToken: "policy-newer-token",
          },
          gate,
        ),
      ),
    ).toBe("inference_admission_policy_stale");
    // The undispatched lease still releases through the normal zero path.
    expect(
      (await post("/release", { requestId: "policy-newer" }, gate)).status,
    ).toBe(200);
    expect(
      (
        await post(
          "/hydrate",
          { balanceUsd: 10, balanceRevision: "4", policyGeneration: "x" },
          gate,
        )
      ).status,
    ).toBe(400);
  }, 120_000);

  test("subscriber funding leases pin a well-formed affiliate payout contract", async () => {
    const gate = "org-funding-affiliate";
    const userId = "00000000-0000-0000-0000-000000000002";
    const attribution = {
      affiliateCodeId: "00000000-0000-4000-8000-0000000000a1",
      affiliateUserId: "00000000-0000-4000-8000-0000000000a2",
      affiliateCode: "PARTNER",
      markupPercent: 0.2,
    };
    const lease = (requestId: string, affiliate: unknown) =>
      post(
        "/lease",
        {
          organizationId: "org-miniflare",
          requestId,
          balanceUsd: 10,
          balanceRevision: "3",
          balanceView: "funding",
          estimatedCostUsd: 1.2,
          recovery: {
            version: 1,
            kind: "organization",
            organizationId: "org-miniflare",
            userId,
            requestId,
            model: "test-model",
            provider: "test-provider",
            billingSource: "test",
            description: "Miniflare subscriber affiliate test",
            accounting: { kind: "subscription_funding", affiliate },
          },
        },
        gate,
      );
    expect(
      (await post("/hydrate", { balanceUsd: 10, balanceRevision: "3" }, gate))
        .status,
    ).toBe(200);
    expect(
      (
        await lease("funding-affiliate-ok", {
          attribution,
          payoutSourceId: "ai_billing:affiliate:funding-affiliate-ok",
        })
      ).status,
    ).toBe(200);
    // A self-referral, a missing payout identity, or an extra field is not a
    // recoverable payout contract and never reaches the alarm.
    expect(
      (
        await lease("funding-affiliate-self", {
          attribution: { ...attribution, affiliateUserId: userId },
          payoutSourceId: "ai_billing:affiliate:funding-affiliate-self",
        })
      ).status,
    ).toBe(400);
    expect(
      (await lease("funding-affiliate-nosource", { attribution })).status,
    ).toBe(400);
    expect(
      (
        await lease("funding-affiliate-extra", {
          attribution,
          payoutSourceId: "ai_billing:affiliate:funding-affiliate-extra",
          amount: 1,
        })
      ).status,
    ).toBe(400);
  }, 120_000);
  test("lost dispatch acknowledgment replays one real durable lease without a second hold", async () => {
    const gateName = "deadline-replay";
    expect(
      (
        await post(
          "/hydrate",
          { balanceUsd: 10, balanceRevision: "1" },
          gateName,
        )
      ).status,
    ).toBe(200);
    const recovery = {
      version: 1,
      kind: "organization",
      organizationId: "org-miniflare",
      requestId: "deadline-replay",
      userId: "user-deadline",
      model: "test-model",
      provider: "test-provider",
      billingSource: "test",
      description: "Replay contract",
      accounting: { kind: "direct_debit" },
    };
    const body = {
      organizationId: "org-miniflare",
      requestId: "deadline-replay",
      balanceUsd: 10,
      balanceRevision: "1",
      estimatedCostUsd: 1,
      recovery,
    };
    const replies: Array<{ availableUsd: number; duplicate?: boolean }> = [];
    const lease: InferenceAdmissionLease = {
      organizationId: "org-miniflare",
      requestId: "deadline-replay",
      estimatedCostUsd: 1,
      providerDispatched: false,
      preProviderCancellationToken: "deadline-capability",
      preparedDispatch: { path: "/lease-dispatched", body, state: "prepared" },
      gate: {
        fetch: async (request: Request) => {
          const response = await post(
            new URL(request.url).pathname,
            (await request.json()) as Record<string, unknown>,
            gateName,
          );
          expect(response.status).toBe(200);
          const text = await response.text();
          replies.push(JSON.parse(text));
          // The real state machine committed; only its first acknowledgment is lost.
          return new Response(replies.length === 1 ? "{" : text, {
            status: response.status,
          });
        },
      } as never,
    };
    await markInferenceAdmissionLeaseDispatched(lease);
    expect(lease.providerDispatched).toBe(true);
    expect(replies).toHaveLength(2);
    expect(replies[0].availableUsd).toBe(9);
    expect(replies[1]).toMatchObject({ availableUsd: 9, duplicate: true });
    expect(lease.preProviderCancellationToken).toBeUndefined();
  }, 120_000);

  // Production release/settlement functions and the production DO run here.
  // Only the transport acknowledgement is controllable; no database, provider,
  // collected-money result or canonical receipt is fabricated by this fixture.
  function isZeroGateRequest(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }
  async function zeroReleaseFixture(name: string) {
    const gateName = `d1-zero-${name}`,
      requestId = `speech:d1-${name}:stt`;
    expect(
      (
        await post(
          "/hydrate",
          { balanceUsd: 10, balanceRevision: "1" },
          gateName,
        )
      ).status,
    ).toBe(200);
    const recovery = {
      version: 1,
      kind: "organization",
      organizationId: "org-miniflare",
      requestId,
      userId: "d1-owner",
      model: "test-model",
      provider: "test-provider",
      billingSource: "test",
      description: "Zero-release evidence fixture",
      accounting: { kind: "direct_debit" },
    };
    expect(
      (
        await post(
          "/lease",
          {
            organizationId: "org-miniflare",
            requestId,
            balanceUsd: 10,
            balanceRevision: "1",
            estimatedCostUsd: 1,
            recovery,
          },
          gateName,
        )
      ).status,
    ).toBe(200);
    let calls = 0;
    let acknowledge = async (response: Response): Promise<Response> => response;
    const lease: InferenceAdmissionLease = {
      organizationId: "org-miniflare",
      requestId,
      estimatedCostUsd: 1,
      providerDispatched: false,
      gate: {
        fetch: async (input, init) => {
          calls++;
          const request = new Request(input, init);
          const body: unknown = await request.json();
          if (!isZeroGateRequest(body))
            throw new Error("Expected gate request object");
          const response = await post(
            new URL(request.url).pathname,
            body,
            gateName,
          );
          return acknowledge(
            new Response(await response.text(), { status: response.status }),
          );
        },
      },
    };
    return {
      lease,
      requestId,
      get calls() {
        return calls;
      },
      setAcknowledge(fn: typeof acknowledge) {
        acknowledge = fn;
      },
      async fullCapacityAvailable() {
        const nextId = `${requestId}:after`;
        return (
          await post(
            "/lease",
            {
              organizationId: "org-miniflare",
              requestId: nextId,
              balanceUsd: 10,
              balanceRevision: "1",
              estimatedCostUsd: 10,
              recovery: { ...recovery, requestId: nextId },
            },
            gateName,
          )
        ).status;
      },
    };
  }

  test("actual DO zero release emits exact identity only after its explicit acknowledgement", async () => {
    const f = await zeroReleaseFixture("acknowledged");
    const receipts: Readonly<InferenceAdmissionZeroReleaseReceipt>[] = [];
    expect(
      await releaseInferenceAdmissionLease(f.lease, (receipt) =>
        receipts.push(receipt),
      ),
    ).toBeUndefined();
    expect(f.calls).toBe(1);
    expect(receipts).toEqual([
      {
        version: 1,
        organizationId: "org-miniflare",
        requestId: f.requestId,
        state: "released_zero",
      },
    ]);
    expect(await f.fullCapacityAvailable()).toBe(200);
  }, 120_000);

  test.each(["prepared", "rejected"] as const)(
    "known %s dispatch emits never-reserved identity without a gate call",
    async (state) => {
      let calls = 0;
      const receipts: Readonly<InferenceAdmissionZeroReleaseReceipt>[] = [];
      const lease: InferenceAdmissionLease = {
        organizationId: "org-prepared",
        requestId: `speech:${state}:tts`,
        estimatedCostUsd: 1,
        providerDispatched: false,
        preProviderCancellationToken: "unused-capability",
        preparedDispatch: { path: "/lease-dispatched", body: {}, state },
        gate: {
          fetch: async () => {
            calls++;
            throw new Error("Prepared release must not call gate");
          },
        },
      };
      expect(
        await releaseInferenceAdmissionLease(lease, (receipt) =>
          receipts.push(receipt),
        ),
      ).toBeUndefined();
      expect(calls).toBe(0);
      expect(receipts).toEqual([
        {
          version: 1,
          organizationId: "org-prepared",
          requestId: `speech:${state}:tts`,
          state: "not_reserved",
        },
      ]);
      expect(lease.preparedDispatch).toBeUndefined();
      expect(lease.preProviderCancellationToken).toBeUndefined();
    },
  );

  test("a lost release acknowledgement cannot emit zero proof despite the real DO releasing its hold", async () => {
    const f = await zeroReleaseFixture("lost-ack");
    const receipts: Readonly<InferenceAdmissionZeroReleaseReceipt>[] = [];
    f.setAcknowledge(async (response) => {
      expect(response.status).toBe(200);
      throw new Error("Lost acknowledgement after actual release");
    });
    await expect(
      releaseInferenceAdmissionLease(f.lease, (receipt) =>
        receipts.push(receipt),
      ),
    ).rejects.toBeInstanceOf(Error);
    expect(receipts).toEqual([]);
    expect(f.calls).toBe(1);
    expect(await f.fullCapacityAvailable()).toBe(200);
  }, 120_000);

  test.each(["false", "wrong-state", "invalid-json", "404", "timeout"])(
    "a %s release acknowledgement cannot emit zero proof",
    async (fault) => {
      const f = await zeroReleaseFixture(`invalid-${fault}`);
      const receipts: Readonly<InferenceAdmissionZeroReleaseReceipt>[] = [];
      f.setAcknowledge(async () => {
        if (fault === "timeout")
          throw new DOMException("Acknowledgement timed out", "TimeoutError");
        if (fault === "404") return new Response(null, { status: 404 });
        if (fault === "invalid-json") return new Response("{");
        return Response.json(
          fault === "false" ? { released: false } : { dispatched: true },
        );
      });
      await expect(
        releaseInferenceAdmissionLease(f.lease, (receipt) =>
          receipts.push(receipt),
        ),
      ).rejects.toBeInstanceOf(Error);
      expect(receipts).toEqual([]);
      expect(f.calls).toBe(1);
    },
    120_000,
  );

  test("ambiguous not-found cleanup retains legacy void without authoritative zero proof", async () => {
    const f = await zeroReleaseFixture("ambiguous-not-found");
    f.lease.preparedDispatch = {
      path: "/lease-dispatched",
      body: {},
      state: "ambiguous",
    };
    f.setAcknowledge(async () =>
      Response.json(
        { code: "inference_admission_lease_not_found" },
        { status: 409 },
      ),
    );
    const receipts: Readonly<InferenceAdmissionZeroReleaseReceipt>[] = [];
    expect(
      await releaseInferenceAdmissionLease(f.lease, (receipt) =>
        receipts.push(receipt),
      ),
    ).toBeUndefined();
    expect(receipts).toEqual([]);
    expect(f.calls).toBe(1);
  }, 120_000);

  test("zero settlement forwards the real observer while ordinary callers retain Promise<void>", async () => {
    const observed = await zeroReleaseFixture("settle-observed");
    const receipts: Readonly<InferenceAdmissionZeroReleaseReceipt>[] = [];
    expect(
      await settleInferenceAdmissionLease(
        observed.lease,
        0,
        0,
        undefined,
        (receipt) => receipts.push(receipt),
      ),
    ).toBeUndefined();
    expect(receipts).toEqual([
      {
        version: 1,
        organizationId: "org-miniflare",
        requestId: observed.requestId,
        state: "released_zero",
      },
    ]);
    const legacy = await zeroReleaseFixture("settle-legacy");
    expect(
      await settleInferenceAdmissionLease(legacy.lease, 0, 0),
    ).toBeUndefined();
    expect(legacy.calls).toBe(1);
    expect(await legacy.fullCapacityAvailable()).toBe(200);
  }, 120_000);

  test("release evidence keeps the exact entry identity if a caller mutates its lease while acknowledgement is pending", async () => {
    const f = await zeroReleaseFixture("identity-snapshot");
    let acknowledge: () => void = () => {
      throw new Error("Acknowledgement not armed");
    };
    let entered: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.setAcknowledge(async (response) => {
      entered();
      await new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
      return response;
    });
    const receipts: Readonly<InferenceAdmissionZeroReleaseReceipt>[] = [];
    const release = releaseInferenceAdmissionLease(f.lease, (receipt) =>
      receipts.push(receipt),
    );
    await waiting;
    f.lease.organizationId = "wrong-org";
    f.lease.requestId = "wrong-request";
    acknowledge();
    await release;
    expect(receipts).toEqual([
      {
        version: 1,
        organizationId: "org-miniflare",
        requestId: f.requestId,
        state: "released_zero",
      },
    ]);
    expect(f.calls).toBe(1);
  }, 120_000);
});
