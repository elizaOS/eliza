/**
 * Runs the production Shared conversation coordinator in Workerd and proves a
 * committed Personal Shared -> Dedicated cutover cannot reopen Shared for a
 * reminder turn. Network cases exercise actual DO scope/history/claim storage
 * and actual Shared bridge early replay/conflict; seeded receipts and transport
 * probes are not generated model/provider completions.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { svcSign, svcVerify } from "@elizaos/plugin-network/svc-auth";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { Miniflare } from "miniflare";
import {
  type NetworkAppId,
  networkMembershipScopeId,
} from "../../shared/src/lib/services/shared-runtime/network-membership-client";
import type {
  NetworkSharedTurnContext,
  NetworkSharedTurnObservation,
} from "../../shared/src/lib/services/shared-runtime/network-shared-context";
import {
  legacyNetworkPersonalSharedAgentId,
  personalSharedAgentId,
} from "../../shared/src/lib/services/shared-runtime/personal-shared-identity";
import {
  SharedRuntimeChatService,
  type SharedRuntimeHistoryStore,
  type SharedTurnClaimStore,
  type SharedTurnTerminalResult,
  sharedRuntimeRoomKey,
} from "../../shared/src/lib/services/shared-runtime/shared-runtime-chat";

const RUNTIME_BOUNDARIES = {
  fallbackAuthority:
    /packages[\\/]cloud[\\/]shared[\\/]src[\\/]lib[\\/]services[\\/]personal-dedicated-fallback\.ts$/,
  usersRepository:
    /packages[\\/]cloud[\\/]shared[\\/]src[\\/]db[\\/]repositories[\\/]users\.ts$/,

  apiErrors:
    /packages[\\/]cloud[\\/]shared[\\/]src[\\/]lib[\\/]api[\\/]errors\.ts$/,
  apnsProvider:
    /packages[\\/]cloud[\\/]shared[\\/]src[\\/]lib[\\/]mobile-push[\\/]apns-provider\.ts$/,
  databaseClient:
    /packages[\\/]cloud[\\/]shared[\\/]src[\\/]db[\\/]client\.ts$/,
  historyRepository:
    /packages[\\/]cloud[\\/]shared[\\/]src[\\/]db[\\/]repositories[\\/]shared-runtime-history\.ts$/,
  logger:
    /packages[\\/]cloud[\\/]shared[\\/]src[\\/]lib[\\/]utils[\\/]logger\.ts$/,
  sharedElizaRuntime:
    /packages[\\/]cloud[\\/]shared[\\/]src[\\/]lib[\\/]services[\\/]shared-runtime[\\/]shared-eliza-runtime\.ts$/,
  sharedRuntimeChat:
    /packages[\\/]cloud[\\/]shared[\\/]src[\\/]lib[\\/]services[\\/]shared-runtime[\\/]shared-runtime-chat\.ts$/,
  sharedRuntimeErrors:
    /packages[\\/]cloud[\\/]shared[\\/]src[\\/]lib[\\/]services[\\/]shared-runtime[\\/]shared-runtime-errors\.ts$/,
  cachedAgentDates:
    /packages[\\/]cloud[\\/]shared[\\/]src[\\/]lib[\\/]services[\\/]shared-runtime[\\/]cached-agent-dates\.ts$/,
  tierUpgradeTarget:
    /packages[\\/]cloud[\\/]shared[\\/]src[\\/]lib[\\/]services[\\/]agent-tier-upgrade-target\.ts$/,
} as const;

const RUNTIME_STUBS = {
  fallbackAuthority: `
    export function resolvePersonalDedicatedRoute() { throw new Error("Unexpected Dedicated route"); }
    export async function resolvePersonalFallbackCutoverRecovery() {
      const response = await fetch("https://fallback-authority.test/state");
      return await response.json();
    }
  `,
  usersRepository: `export const usersRepository = { async findByPhoneNumberWithOrganization(phone) { const owner = { "+14155550805": ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"], "+14155550802": ["handled-user", "handled-org"], "+14155550803": ["legacy-intent-user", "legacy-intent-org"], "+14155550804": ["retryable-refusal-user", "retryable-refusal-org"], "+14155550844": ["00000000-0000-4000-8000-000000000044", "00000000-0000-4000-8000-000000000045"] }[phone] ?? ["continuity-user", "continuity-org"]; return { id: owner[0], organization_id: owner[1], phone_number: phone, phone_verified: true, is_active: true, deleted_at: null, organization: { is_active: true } }; } };`,

  apiErrors: `
    export class InsufficientCreditsError extends Error {}
    export class RateLimitError extends Error {}
  `,
  apnsProvider: `
    export function resolveCloudApnsConfig() { return null; }
    export class CloudApnsProvider {
      async send() { throw new Error("APNs is outside this cutover test"); }
    }
  `,
  cachedAgentDates: `
    export function rehydrateCachedAgentDates(agent) { return agent; }
  `,
  coreEdge: `
    export { MediaFetchError, readResponseWithLimit } from ${JSON.stringify(
      fileURLToPath(
        new URL("../../../core/src/media/fetch.ts", import.meta.url),
      ),
    )};
    export { trimEndCharacters } from ${JSON.stringify(
      fileURLToPath(
        new URL(
          "../../../core/src/utils/string-boundaries.ts",
          import.meta.url,
        ),
      ),
    )};
    export { isSensitiveKeyName, redactSensitiveText } from ${JSON.stringify(
      fileURLToPath(
        new URL("../../../core/src/security/redact.ts", import.meta.url),
      ),
    )};
    export class ElizaError extends Error {}
    export const ChannelType = {
      SELF: "SELF",
      DM: "DM",
      GROUP: "GROUP",
      VOICE_DM: "VOICE_DM",
      VOICE_GROUP: "VOICE_GROUP",
      FEED: "FEED",
      THREAD: "THREAD",
      WORLD: "WORLD",
      FORUM: "FORUM",
      AUTONOMOUS: "AUTONOMOUS",
      API: "API",
    };
    export function isBlockedHostname() { return false; }
    export function isPrivateIpAddress() { return false; }
    export function stringToUuid(value) {
      const suffix = String(value).length.toString(16).padStart(12, "0").slice(-12);
      return "00000000-0000-5000-8000-" + suffix;
    }
  `,
  databaseClient: `
    export async function runWithDbCacheAsync(operation) {
      return await operation();
    }
  `,
  historyRepository: `
    export const sharedRuntimeHistoryRepository = {
      async get() { return []; },
      async merge(agentId, channelId, history) {
        if (!agentId.startsWith("mirror-idle-fixture-")) return;
        const response = await fetch("https://mirror-idle.test/" + agentId, {
          method: "POST", body: JSON.stringify({ channelId, history }),
        });
        if (!response.ok) throw new Error("Controlled mirror rejection");
        await response.body?.cancel();
      },
      async deleteByAgent() {},
    };
  `,
  logger: `
    export const logger = {
      debug() {}, info() {}, warn() {}, error() {},
    };
  `,
  sharedElizaRuntime: "export async function prewarmSharedElizaRuntime() {}",
  sharedRuntimeChat: `
    export const sharedRuntimeChatService = {
      async getHistory(agentId, roomId, store) {
        return await store.load(agentId, roomId);
      },
      async bridge(agent, rpc, options) {
        if (agent.id.startsWith("mirror-idle-fixture-")) {
          const result = { jsonrpc: "2.0", id: rpc.id, result: { text: "saved" } };
          const decision = await options.turnClaims.claim(rpc.id, rpc.params.text);
          if (decision.state === "replay") return decision.result;
          await options.historyStore.merge(agent.id, rpc.params.roomId, [
            { id: rpc.id, role: "user", content: rpc.params.text, createdAt: Date.now() },
          ]);
          await options.turnClaims.complete(rpc.id, result);
          return result;
        }
        if (rpc.id === "network-transport-probe") {
          return { jsonrpc: "2.0", id: rpc.id, result: { observation: options.trustedNetworkContext ?? null, roomId: rpc.params.roomId } };
        }
        if (rpc.id === "fallback-account-state") {
          // Echo the server-owned options the coordinator admitted, plus the
          // exact history the turn would load for its room.
          const history = await options.historyStore.load(agent.id, rpc.params.roomId);
          return {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              text: JSON.stringify({
                accountState: options.trustedAccountState ?? null,
                funding: options.funding,
                history,
              }),
            },
          };
        }
        if (rpc.id === "continuity-read") {
          return { jsonrpc: "2.0", id: rpc.id, result: { history: await options.historyStore.load(agent.id, rpc.params.roomId) } };

        }
        await fetch("https://model-probe.test/v1/chat/completions", {
          method: "POST",
          body: "unexpected-shared-reminder-inference",
        });
        throw new Error("Committed cutover reached Shared inference");
      },
      async stream(agent, rpc, options) {
        if (rpc.id === "fallback-account-state-stream") {
          // Echo the server-owned account state the streaming turn admitted.
          const body = JSON.stringify({
            accountState: options.trustedAccountState ?? null,
            funding: options.funding,
          });
          return new Response("event: done\\ndata: " + body + "\\n\\n", {
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (rpc.id === "barge-eviction") {
          const roomId = rpc.params.roomId;
          const interrupted = [
            {
              id: "workerd-interrupted-user",
              role: "user",
              content: rpc.params.text,
              createdAt: 1787184001000,
            },
            {
              id: "workerd-interrupted-assistant",
              role: "assistant",
              content: "partial answer",
              createdAt: 1787184001001,
              interrupted: true,
            },
          ];
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("event: chunk\\ndata: {}\\n\\n"));
            },
            async cancel() {
              options.historyStore.stagePending(agent.id, roomId, interrupted);
              options.executionCtx.waitUntil((async () => {
                const response = await fetch("https://finalization-gate.test/wait");
                // Drain the outbound body so the fixture does not retain a
                // Workerd reference while the test evicts the Durable Object.
                await response.text();
                throw new Error("simulated off-queue finalization failure");
              })());
            },
          }), { headers: { "content-type": "text/event-stream" } });
        }
        await fetch("https://model-probe.test/v1/chat/completions", {
          method: "POST",
          body: "unexpected-shared-reminder-inference",
        });
        throw new Error("Committed cutover reached Shared inference");
      },
      async recordLifecycleEvent(agentId, roomId, event, store) {
        await store.merge(agentId, roomId, [event]);
      },
    };
  `,
  sharedRuntimeErrors:
    "export class PersonalCutoverHoldError extends Error {} export class SharedRuntimeTurnError extends Error {} export class SharedRuntimeCacheWarmingError extends Error {} export class SharedTurnConflictError extends Error {}",
  tierUpgradeTarget:
    "export async function findActivePersonalDedicatedTarget() { return null; }",
} as const;

const HANDLED_ROUTE_STUBS: Record<string, string> = {
  "@elizaos/cloud-shared/lib/services/shared-runtime/network-shared-turn":
    'export function prepareNetworkSharedTurnForAccount() { throw new Error("Handled replies must not load optional model context"); }',
  "@elizaos/auth/kms":
    'export function createKmsClient() { throw new Error("Capture encryption is outside this delivery fixture"); } export function resolveKmsBackend() { throw new Error("Capture encryption is outside this delivery fixture"); } export function orgKey() { throw new Error("Capture encryption is outside this delivery fixture"); } export function systemKey() { throw new Error("Capture encryption is outside this delivery fixture"); }',
  "@elizaos/cloud-shared/lib/services/personal-conversation-repair":
    'export function repairPersonalConversation() { throw new Error("Unexpected repair"); }',
  "@elizaos/cloud-shared/lib/services/personal-dedicated-fallback-reconcile":
    'export function reconcilePersonalFallbackIntoDedicated() { throw new Error("Unexpected Dedicated reconciliation"); }',

  "@elizaos/cloud-shared/lib/observability/http-telemetry":
    "export function resolveElizaTraceId() { return 'controlled-trace'; }",
  "@elizaos/cloud-shared/db/repositories/personal-shared-group-consent":
    "export const personalSharedGroupConsentRepository = {};",
  "@elizaos/cloud-shared/db/repositories/personal-shared-group-participants":
    "export const personalSharedGroupParticipantsRepository = {};",
  "@elizaos/cloud-shared/db/repositories/personal-shared-groups":
    "export const personalSharedGroupsRepository = {};",
  "@elizaos/cloud-shared/lib/network/member-store":
    'export function serviceNetworkStoreFactory() { throw new Error("Handled turns must not load model context"); }',
  "@elizaos/cloud-shared/lib/services/eliza-app":
    'export const elizaAppUserService = { async resolvePersonalDelivery(input) { globalThis.__phoneOwnerCalls = (globalThis.__phoneOwnerCalls ?? 0) + 1; if (input.platform !== "phone") throw new Error("Unexpected account owner"); return { userId: input.phoneNumber === "+14155550805" ? "00000000-0000-4000-8000-000000000001" : input.phoneNumber === "+14155550802" ? "handled-user" : "continuity-user", organizationId: input.phoneNumber === "+14155550805" ? "00000000-0000-4000-8000-000000000002" : input.phoneNumber === "+14155550802" ? "handled-org" : "continuity-org", dedicatedTarget: null, isNew: globalThis.__phoneOwnerCalls === 1, resolution: "fixture-phone-owner" }; } };',
  "@elizaos/cloud-shared/lib/services/eliza-app/blooio-media-allowlist":
    "export function isAllowedBlooioMediaUrl() { return false; }",
  "@elizaos/cloud-shared/lib/services/eliza-app/describe-inbound-media":
    "export const MAX_INBOUND_MEDIA_IMAGES = 4;",
  "@elizaos/cloud-shared/lib/services/eliza-app/inbound-media-enrichment":
    'export function enrichInboundImageMedia() { throw new Error("No model or provider enrichment is allowed"); }',
  "@elizaos/cloud-shared/lib/services/eliza-app/onboarding-chat":
    'export function runOnboardingChat() { throw new Error("Unexpected onboarding model"); }',
  "@elizaos/cloud-shared/lib/services/eliza-sandbox":
    "export const elizaSandboxService = {};",
  "@elizaos/cloud-shared/lib/services/personal-dedicated-delivery":
    'export function preparePersonalDedicatedDelivery() { throw new Error("Dedicated must refuse before send"); }',
  "@elizaos/cloud-shared/lib/services/shared-runtime/personal-shared-agent":
    'export function personalSharedAgent() { throw new Error("Handled replies do not create a second runtime"); }',
  "@elizaos/cloud-shared/lib/services/shared-runtime/prewarm-shared-agent":
    'export function prewarmPersonalSharedAgentTurnCaches() { throw new Error("Handled replies do not prewarm a model"); }',
  "@elizaos/cloud-shared/lib/services/shared-runtime/resolve-shared-agent":
    "export function resolveSharedRuntimeWorkerRequestContext(c) { return { namespace: c.env.SHARED_RUNTIME_CONVERSATIONS, executionCtx: { waitUntil() {} } }; }",
  "@elizaos/cloud-shared/lib/services/shared-runtime/shared-rest-adapter":
    'export function sharedRestMessageSend() { throw new Error("Handled replies must not infer"); } export function sharedTurnServerTiming() { return ""; }',
};

describe("Personal Shared cutover reminder containment in Workerd", () => {
  let buildDirectory: string;
  let miniflare: Miniflare;
  const modelRequests: string[] = [];
  let fallbackResolution = "pending";
  let fallbackAuthorityReads = 0;
  const gatewayRequests: Array<Record<string, unknown>> = [];
  // When set, the gateway never records a send: /internal/deliver answers 502
  // and a receipt read finds no claim.
  let gatewayMode: "accepted" | "store_down" = "accepted";
  let gatewayDown: Array<{ path: string; abandonUnclaimed: boolean }> | null =
    null;
  const serviceAcknowledgements: Array<Record<string, unknown>> = [];
  let gatewayJWT: string;
  let publicKey: string;
  let serviceReplyMode: "accepted" | "oversize" | "redirect" = "accepted";

  const mirrorOutcomes = new Map<
    string,
    (request: Request) => Promise<Response>
  >();
  const mirrorAlarms = new Map<string, () => void>();

  let releaseFinalizationGate = () => {};
  const finalizationGate = new Promise<void>((resolve) => {
    releaseFinalizationGate = resolve;
  });

  beforeAll(async () => {
    const pair = await generateKeyPair("ES256", { extractable: true });
    publicKey = Buffer.from(await exportSPKI(pair.publicKey)).toString(
      "base64",
    );
    gatewayJWT = await new SignJWT({ service: "webhook-gateway" })
      .setProtectedHeader({ alg: "ES256" })
      .setSubject("controlled-gateway")
      .setIssuer("eliza-cloud")
      .setAudience("eliza-cloud-internal")
      .setIssuedAt()
      .setExpirationTime("60s")
      .setJti("controlled-gateway-token")
      .sign(pair.privateKey);
    const apiDirectory = fileURLToPath(new URL("../", import.meta.url));
    buildDirectory = await mkdtemp(
      join(tmpdir(), "shared-cutover-reminder-workerd-"),
    );
    const coordinatorSource = fileURLToPath(
      new URL("../src/shared-runtime-conversation.ts", import.meta.url),
    );
    const sharedSourceDirectory = fileURLToPath(
      new URL("../../shared/src/", import.meta.url),
    );
    const entrypoint = join(buildDirectory, "worker.ts");
    await Bun.write(
      entrypoint,
      `
        import { SharedRuntimeConversation } from ${JSON.stringify(coordinatorSource)};
        import networkDeliver from ${JSON.stringify(join(apiDirectory, "internal/network/deliver/route.ts"))};
        import handledMessages from ${JSON.stringify(join(apiDirectory, "internal/eliza-app/personal-shared/messages/route.ts"))};
        import { Hono } from ${JSON.stringify(fileURLToPath(import.meta.resolve("hono")))};
        import { runWithCloudBindingsAsync } from ${JSON.stringify(join(sharedSourceDirectory, "lib/runtime/cloud-bindings.ts"))};
        const handledApp = new Hono().route("/api/internal/eliza-app/personal-shared/messages", handledMessages);

        export class TestSharedRuntimeConversation extends SharedRuntimeConversation {
          constructor(state, env) {
            super(state, env);
            this.testState = state;
          }

          async fetch(request) {
            if (new URL(request.url).pathname === "/__test/mirror-idle") {
              const body = await request.json();
              const storage = this.testState.storage;
              if (body.conversation) await storage.put("conversation", body.conversation);
              if (body.deadlines) await storage.put("alarm-deadlines", body.deadlines);
              if (body.joinMirror) await this.mirrorQueue;
              if (body.fire) {
                this.mirrorAlarmName = request.headers.get("x-test-room");
                await storage.setAlarm(Date.now());
                return Response.json({ armed: true });
              }
              return Response.json({
                conversation: await storage.get("conversation"),
                deadlines: await storage.get("alarm-deadlines"),
                claims: await storage.get("turn-claims"),
                alarm: await storage.getAlarm(),
              });
            }
            if (new URL(request.url).pathname === "/__test/claims") {
              const body = await request.json();
              const claims = this.turnClaims();
              const decision = await claims.claim(body.key, body.hash);
              if (decision.state === "claimed" && body.seedResult) {
                await claims.complete(body.key, body.seedResult);
                return Response.json(await claims.claim(body.key, body.hash));
              }
              return Response.json(decision);
            }
            if (new URL(request.url).pathname === "/__test/history-store") {
              const body = await request.json();
              const store = this.historyStore(true);
              return Response.json(body.messages
                ? await store.merge(body.agentId, body.channelId, body.messages)
                : await store.load(body.agentId, body.channelId));
            }
            if (new URL(request.url).pathname === "/__test/seed-prepared-intent") {
              const body = await request.json();
              const storage = this.testState.storage;
              await storage.put(body.key, body.intent);
              await storage.put("network-delivery-active", body.key);
              const existing = await storage.get("alarm-deadlines") ?? {};
              await storage.put("alarm-deadlines", {
                ...existing,
                networkDeliveryRetryAt: 1,
              });
              return Response.json({ seeded: true });
            }
            if (new URL(request.url).pathname === "/__test/network-alarm") {
              await request.json();
              const storage = this.testState.storage;
              const existing = await storage.get("alarm-deadlines") ?? {};
              await storage.put("alarm-deadlines", {
                ...existing, networkDeliveryRetryAt: 1, networkDeliveryAckRetryAt: 1,
              });
              await super.alarm();
              return Response.json({
                active: !!(await storage.get("network-delivery-active")),
                acks: (await storage.get("network-delivery-ack-pending") ?? []).length,
              });
            }
            if (new URL(request.url).pathname === "/__test/legacy-intents") {
              await request.json();
              // Rewrite delivery intents as stored before dispatchedAt existed.
              const intents = await this.testState.storage.list({ prefix: "network-delivery:" });
              for (const [key, intent] of intents) {
                const { dispatchedAt: _dispatchedAt, ...legacy } = intent;
                await this.testState.storage.put(key, legacy);
              }
              return Response.json({ success: true });
            }
            if (new URL(request.url).pathname === "/__test/seed") {
              const body = await request.json();
              await this.testState.storage.put("conversation", body.conversation);
              return Response.json({ success: true });
            }
            if (new URL(request.url).pathname === "/__test/barge") {
              const response = await super.fetch(new Request(
                "https://runtime.test/stream",
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: await request.text(),
                },
              ));
              const reader = response.body.getReader();
              await reader.read();
              await reader.cancel("barge-in");
              return Response.json({ success: true });
            }
            return await super.fetch(request);
          }

          async alarm() {
            await super.alarm();
            if (this.mirrorAlarmName) {
              const response = await fetch("https://mirror-alarm.test/" + this.mirrorAlarmName);
              await response.body?.cancel();
            }
          }
        }

        export class DisabledSharedRuntimeConversation extends TestSharedRuntimeConversation {
          constructor(state, env) { super(state, { ...env, NETWORK_PERSONAL_CONTINUITY_ENABLED: undefined }); }
        }
        export default {
          async fetch(request, env, ctx) {
            if (new URL(request.url).pathname === "/__test/phone-owner-count") return Response.json({ calls: globalThis.__phoneOwnerCalls ?? 0 });
            if (new URL(request.url).pathname === "/api/internal/eliza-app/personal-shared/messages") return await runWithCloudBindingsAsync(env, () => handledApp.fetch(request, env, ctx));
            if (new URL(request.url).pathname === "/signed-deliver") return await networkDeliver.fetch(new Request("https://runtime.test/", request), env);
            const name = request.headers.get("x-test-room");
            if (!name) return new Response("missing room", { status: 400 });
            const namespace = new URL(request.url).pathname.startsWith("/disabled") ? env.DISABLED_CONVERSATIONS : env.SHARED_RUNTIME_CONVERSATIONS;
            const id = namespace.idFromName(name);
            const stub = namespace.get(id);
            return await stub.fetch(request);
          },
        };
      `,
    );

    const outputPath = join(buildDirectory, "worker.mjs");
    const buildScriptPath = join(buildDirectory, "build-worker.mjs");
    await Bun.write(
      buildScriptPath,
      `
        import { join } from "node:path";

        const boundary = (source) => new RegExp(source);
        const result = await Bun.build({
          entrypoints: [process.env.SHARED_CUTOVER_ENTRYPOINT],
          format: "esm",
          target: "browser",
          conditions: ["eliza-source", "worker", "browser"],
          external: ["node:*"],
          plugins: [{
            name: "shared-cutover-reminder-runtime-boundaries",
            setup(build) {
              const handledStubs = ${JSON.stringify(HANDLED_ROUTE_STUBS)};
              handledStubs["@elizaos/cloud-shared/lib/services/eliza-app/user-service"] = handledStubs["@elizaos/cloud-shared/lib/services/eliza-app"];
              build.onLoad({ filter: /jwt-internal-denylist[.]ts$/ }, () => ({ loader: "ts", contents: "export function isDenylistConfigured() { return false; } export async function isJtiRevoked() { throw new Error('Bounded Gateway JWT must skip denylist I/O'); } export async function revokeInternalToken() { throw new Error('No token mutation in fixture'); }" }));
              build.onResolve({ filter: /^@elizaos\\/(?:cloud-shared\\/|auth\\/kms$)/ }, (args) => handledStubs[args.path] ? { path: args.path, namespace: "handled-unused-boundary" } : undefined);
              build.onLoad({ filter: /.*/, namespace: "handled-unused-boundary" }, (args) => ({ loader: "ts", contents: handledStubs[args.path] }));
              build.onResolve({ filter: /^@elizaos\\/core(?:\\/edge)?$/ }, () => ({
                path: "core-edge",
                namespace: "shared-cutover-test-stub",
              }));
              build.onLoad(
                { filter: /^core-edge$/, namespace: "shared-cutover-test-stub" },
                () => ({ loader: "ts", contents: ${JSON.stringify(RUNTIME_STUBS.coreEdge)} }),
              );
              build.onResolve({ filter: /^@\\/(?:db|lib|types)\\// }, (args) => ({
                path: join(
                  process.env.SHARED_CUTOVER_SHARED_SOURCE,
                  args.path.slice(2) + ".ts",
                ),
              }));
              build.onLoad(
                { filter: boundary(${JSON.stringify(RUNTIME_BOUNDARIES.usersRepository.source)}) },
                () => ({ loader: "ts", contents: ${JSON.stringify(RUNTIME_STUBS.usersRepository)} }),
              );
              build.onLoad(
                { filter: boundary(${JSON.stringify(RUNTIME_BOUNDARIES.databaseClient.source)}) },
                () => ({ loader: "ts", contents: ${JSON.stringify(RUNTIME_STUBS.databaseClient)} }),
              );
              build.onLoad(

                { filter: boundary(${JSON.stringify(RUNTIME_BOUNDARIES.sharedRuntimeChat.source)}) },
                () => ({ loader: "ts", contents: ${JSON.stringify(RUNTIME_STUBS.sharedRuntimeChat)} }),
              );
              build.onLoad(
                { filter: boundary(${JSON.stringify(RUNTIME_BOUNDARIES.sharedRuntimeErrors.source)}) },
                () => ({ loader: "ts", contents: ${JSON.stringify(RUNTIME_STUBS.sharedRuntimeErrors)} }),
              );
              build.onLoad(
                { filter: boundary(${JSON.stringify(RUNTIME_BOUNDARIES.cachedAgentDates.source)}) },
                () => ({ loader: "ts", contents: ${JSON.stringify(RUNTIME_STUBS.cachedAgentDates)} }),
              );
              build.onLoad(
                { filter: boundary(${JSON.stringify(RUNTIME_BOUNDARIES.sharedElizaRuntime.source)}) },
                () => ({ loader: "ts", contents: ${JSON.stringify(RUNTIME_STUBS.sharedElizaRuntime)} }),
              );
              build.onLoad(
                { filter: boundary(${JSON.stringify(RUNTIME_BOUNDARIES.historyRepository.source)}) },
                () => ({ loader: "ts", contents: ${JSON.stringify(RUNTIME_STUBS.historyRepository)} }),
              );
              build.onLoad(
                { filter: boundary(${JSON.stringify(RUNTIME_BOUNDARIES.fallbackAuthority.source)}) },
                () => ({ loader: "ts", contents: ${JSON.stringify(RUNTIME_STUBS.fallbackAuthority)} }),
              );
              build.onLoad(
                { filter: boundary(${JSON.stringify(RUNTIME_BOUNDARIES.tierUpgradeTarget.source)}) },
                () => ({ loader: "ts", contents: ${JSON.stringify(RUNTIME_STUBS.tierUpgradeTarget)} }),
              );
              build.onLoad(
                { filter: boundary(${JSON.stringify(RUNTIME_BOUNDARIES.logger.source)}) },
                () => ({ loader: "ts", contents: ${JSON.stringify(RUNTIME_STUBS.logger)} }),
              );
              build.onLoad(
                { filter: boundary(${JSON.stringify(RUNTIME_BOUNDARIES.apnsProvider.source)}) },
                () => ({ loader: "ts", contents: ${JSON.stringify(RUNTIME_STUBS.apnsProvider)} }),
              );
              build.onLoad(
                { filter: boundary(${JSON.stringify(RUNTIME_BOUNDARIES.apiErrors.source)}) },
                () => ({ loader: "ts", contents: ${JSON.stringify(RUNTIME_STUBS.apiErrors)} }),
              );
            },
          }],
        });
        if (!result.success) {
          for (const log of result.logs) console.error(log);
          process.exit(1);
        }
        const output = result.outputs[0];
        if (!output) throw new Error("Shared cutover test Worker was not emitted");
        await Bun.write(process.env.SHARED_CUTOVER_OUTPUT, output);
      `,
    );
    const bundle = Bun.spawn({
      cmd: [process.execPath, buildScriptPath],
      cwd: apiDirectory,
      env: {
        ...process.env,
        SHARED_CUTOVER_ENTRYPOINT: entrypoint,
        SHARED_CUTOVER_OUTPUT: outputPath,
        SHARED_CUTOVER_SHARED_SOURCE: sharedSourceDirectory,
      },
      stderr: "pipe",
      stdout: "pipe",
    });
    const [bundleExitCode, bundleStderr, bundleStdout] = await Promise.all([
      bundle.exited,
      new Response(bundle.stderr).text(),
      new Response(bundle.stdout).text(),
    ]);
    if (bundleExitCode !== 0) {
      throw new Error(
        `Failed to bundle Shared cutover reminder test Worker:\n${bundleStderr}${bundleStdout}`,
      );
    }
    miniflare = new Miniflare({
      compatibilityDate: "2026-06-01",
      compatibilityFlags: ["nodejs_compat"],
      modules: true,
      script: await readFile(outputPath, "utf8"),
      outboundService: async (request: Request) => {
        const url = new URL(request.url);
        if (url.hostname === "mirror-idle.test") {
          const outcome = mirrorOutcomes.get(url.pathname.slice(1));
          if (!outcome) throw new Error("Unexpected mirror request");
          return await outcome(request);
        }
        if (url.hostname === "mirror-alarm.test") {
          mirrorAlarms.get(url.pathname.slice(1))?.();
          return new Response(null);
        }
        if (url.hostname === "fallback-authority.test") {
          fallbackAuthorityReads += 1;
          return Response.json(fallbackResolution);
        }
        if (new URL(request.url).hostname === "finalization-gate.test") {
          await finalizationGate;
          return new Response("released");
        }
        if (new URL(request.url).hostname === "network-service-probe.test") {
          const raw = await request.text();
          const proof = await svcVerify(
            "continuity-fixture-service-secret-0123456789",
            {
              method: "POST",
              path: new URL(request.url).pathname,
              headers: request.headers,
              body: raw,
            },
          );
          expect(proof.ok).toBe(true);
          serviceAcknowledgements.push(JSON.parse(raw));
          if (serviceReplyMode === "oversize")
            return new Response("x".repeat(4 * 1024 * 1024 + 1));
          if (serviceReplyMode === "redirect")
            return new Response(null, {
              status: 302,
              headers: {
                Location:
                  "https://forbidden-redirect.test/credentials-must-not-follow",
              },
            });
          return Response.json({ ok: true, replayed: false });
        }
        if (new URL(request.url).hostname === "gateway-probe.test") {
          const body = (await request.json()) as Record<string, unknown>;
          if (gatewayDown) {
            const path = new URL(request.url).pathname;
            gatewayDown.push({
              path,
              abandonUnclaimed: body.abandonUnclaimed === true,
            });
            if (path === "/internal/deliver")
              return new Response("Bad Gateway", { status: 502 });
            if (body.abandonUnclaimed === true)
              return Response.json(
                {
                  success: false,
                  acceptance: "not_accepted",
                  code: "not_claimed",
                  retryable: false,
                },
                { status: 422 },
              );
            return Response.json(
              { success: false, acceptance: "unknown", retryable: false },
              { status: 202 },
            );
          }
          if (gatewayMode === "store_down")
            return Response.json(
              {
                success: false,
                error: "consent ledger unavailable",
                retryable: true,
                acceptance: "not_accepted",
              },
              { status: 503, headers: { "Retry-After": "1" } },
            );
          gatewayRequests.push(body);
          return Response.json({
            success: true,
            idempotencyKey: body.idempotencyKey,
            acceptedAt: "2026-10-09T12:00:00.000Z",
            providerMessageIds: ["controlled-network-receipt"],
          });
        }
        modelRequests.push(request.url);
        return Response.json(
          { error: "unexpected inference" },
          { status: 500 },
        );
      },
      bindings: {
        JWT_SIGNING_PUBLIC_KEY: publicKey,
        NETWORK_SERVICE_URL: "https://network-service-probe.test",
        NETWORK_PERSONAL_CONTINUITY_ENABLED: "true",
        NETWORK_OWNED_INGRESS_POLICY: JSON.stringify({
          project: "eliza-app",
          platform: "blooio",
          phoneNumber: "+14155550805",
          connectorAccountId: "+14155550999",
          messageIdPrefix: "blooio:eliza-app:",
          userId: "00000000-0000-4000-8000-000000000001",
          organizationId: "00000000-0000-4000-8000-000000000002",
        }),
        SERVICE_TURN_SECRET: "continuity-fixture-service-secret-0123456789",
        GATEWAY_INTERNAL_SECRET: "fixture-gateway-secret",
        ELIZA_APP_WEBHOOK_GATEWAY_URL: "https://gateway-probe.test",
      },
      durableObjects: {
        DISABLED_CONVERSATIONS: {
          className: "DisabledSharedRuntimeConversation",
          useSQLite: true,
        },
        SHARED_RUNTIME_CONVERSATIONS: {
          className: "TestSharedRuntimeConversation",
          useSQLite: true,
        },
      },
    });
  }, 120_000);

  afterAll(async () => {
    releaseFinalizationGate();
    await miniflare?.dispose();
    if (buildDirectory) await rm(buildDirectory, { recursive: true });
  });

  async function post(
    room: string,
    path: string,
    body: Record<string, unknown>,
  ) {
    return await miniflare.dispatchFetch(`https://runtime.test${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-room": room,
      },
      body: JSON.stringify(body),
    });
  }

  for (const [name, withPriorRetry] of [
    [
      "a stale idle alarm retains a newer saved turn and its replay claim",
      true,
    ],
    [
      "idle expiry rechecks its deadline after awaiting the dirty snapshot mirror",
      false,
    ],
  ] as const) {
    test(name, async () => {
      const agentId = withPriorRetry
        ? "mirror-idle-fixture-refreshed-before-expiry"
        : "mirror-idle-fixture-refreshed-during-expiry";
      const room = `${agentId}:${agentId}`;
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const alarmEnded = Promise.withResolvers<void>();
      const prior = {
        id: "prior",
        role: "assistant",
        content: "an earlier answer",
        createdAt: Date.now() - 100,
      };
      let attempts = 0;
      mirrorOutcomes.set(agentId, async (request) => {
        const body = (await request.json()) as {
          channelId: string;
          history: Array<{ id: string }>;
        };
        expect(body.channelId).toBe(agentId);
        attempts += 1;
        if (attempts === 1) {
          expect(body.history.map(({ id }) => id)).toEqual([prior.id]);
          started.resolve();
          await release.promise;
          return new Response(null, { status: 503 });
        }
        expect(body.history.map(({ id }) => id)).toEqual([
          prior.id,
          "new-turn",
        ]);
        return new Response(null, { status: 204 });
      });
      mirrorAlarms.set(room, alarmEnded.resolve);
      const turn = {
        operation: "bridge",
        agent: {
          id: agentId,
          organization_id: "fixture-organization",
          agent_name: "Mirror fixture",
          execution_tier: "shared",
        },
        rpc: {
          jsonrpc: "2.0",
          id: "new-turn",
          method: "message.send",
          params: { roomId: agentId, text: "a newer user message" },
        },
      };
      try {
        const due = Date.now() - 1;
        const seeded = await post(room, "/__test/mirror-idle", {
          conversation: {
            agentId,
            channelId: agentId,
            version: 1,
            dirty: true,
            history: [prior],
          },
          deadlines: {
            idleExpiryAt: due,
            ...(withPriorRetry && { mirrorRetryAt: due }),
          },
          fire: true,
        });
        expect(await seeded.json()).toEqual({ armed: true });
        await started.promise;
        const saved = await post(room, "/bridge", turn);
        expect(await saved.json()).toEqual({
          jsonrpc: "2.0",
          id: "new-turn",
          result: { text: "saved" },
        });
        const before = (await (
          await post(room, "/__test/mirror-idle", {})
        ).json()) as {
          deadlines: { idleExpiryAt: number };
        };
        expect(before.deadlines.idleExpiryAt).toBeGreaterThan(Date.now());
        release.resolve();
        await alarmEnded.promise;
        const after = await (
          await post(room, "/__test/mirror-idle", { joinMirror: true })
        ).json();
        expect(after).toMatchObject({
          conversation: {
            version: 2,
            dirty: false,
            history: [prior, { id: "new-turn" }],
          },
          deadlines: before.deadlines,
          claims: [{ key: "new-turn", result: { result: { text: "saved" } } }],
          alarm: before.deadlines.idleExpiryAt,
        });
        const replay = await post(room, "/bridge", turn);
        expect(await replay.json()).toEqual({
          jsonrpc: "2.0",
          id: "new-turn",
          result: { text: "saved" },
        });
        const replayed = await (
          await post(room, "/__test/mirror-idle", {})
        ).json();
        expect(replayed).toEqual(after);
        expect(attempts).toBe(2);
      } finally {
        release.resolve();
      }
    }, 30_000);
  }

  test("idle expiry retains a failed mirror and retires only after an acknowledged retry", async () => {
    const agentId = "mirror-idle-fixture-retry";
    const room = `${agentId}:${agentId}`;
    const history = [
      {
        id: "prior",
        role: "assistant",
        content: "retain the complete message",
        createdAt: Date.now(),
      },
    ];
    const conversation = {
      agentId,
      channelId: agentId,
      version: 1,
      dirty: true,
      history,
    };
    const ended = Promise.withResolvers<void>();
    const retryEnded = Promise.withResolvers<void>();
    let attempts = 0;
    mirrorAlarms.set(room, ended.resolve);
    mirrorOutcomes.set(agentId, async (request) => {
      const mirrored = (await request.json()) as {
        channelId: string;
        history: typeof history;
      };
      expect(mirrored).toEqual({ channelId: agentId, history });
      attempts += 1;
      return new Response(null, { status: attempts === 1 ? 503 : 204 });
    });
    const claim = await post(room, "/__test/claims", {
      key: "prior-turn",
      hash: "prior-hash",
      seedResult: {
        jsonrpc: "2.0",
        id: "prior-turn",
        result: { text: "saved" },
      },
    });
    expect(await claim.json()).toMatchObject({ state: "replay" });

    const due = Date.now() - 1;
    const seeded = await post(room, "/__test/mirror-idle", {
      conversation,
      deadlines: { idleExpiryAt: due },
      fire: true,
    });
    expect(await seeded.json()).toEqual({ armed: true });
    await ended.promise;
    const retained = (await (
      await post(room, "/__test/mirror-idle", {})
    ).json()) as {
      conversation: typeof conversation;
      claims: Array<{ key: string; result: { result: { text: string } } }>;
      deadlines: { idleExpiryAt: number; mirrorRetryAt: number };
      alarm: number;
    };
    expect(retained).toMatchObject({
      conversation,
      claims: [{ key: "prior-turn", result: { result: { text: "saved" } } }],
    });
    expect(retained.deadlines.idleExpiryAt).toBeGreaterThan(Date.now());
    expect(retained.deadlines.mirrorRetryAt).toBeGreaterThan(Date.now());
    expect(retained.alarm).toBe(
      Math.min(
        retained.deadlines.idleExpiryAt,
        retained.deadlines.mirrorRetryAt,
      ),
    );
    expect(attempts).toBe(1);

    // Advance only the persisted deadlines so Workerd invokes the real alarm
    // again without waiting for the production retry delay.
    mirrorAlarms.set(room, retryEnded.resolve);
    const retry = await post(room, "/__test/mirror-idle", {
      deadlines: { idleExpiryAt: due, mirrorRetryAt: due },
      fire: true,
    });
    expect(await retry.json()).toEqual({ armed: true });
    await retryEnded.promise;
    const retired = await (await post(room, "/__test/mirror-idle", {})).json();
    expect(retired).toEqual({ alarm: null });
    expect(attempts).toBe(2);
  }, 30_000);

  test("a committed seal rejects a reminder before history mutation or inference", async () => {
    const personalAgent = {
      id: "personal:cutover-reminder-miniflare",
      organization_id: "organization-cutover-miniflare",
      user_id: "user-cutover-miniflare",
      character_id: null,
      agent_name: "Eliza",
      agent_config: { character: { name: "Eliza" } },
      execution_tier: "shared",
    };
    const history = [
      {
        id: "turn-before-cutover",
        role: "user",
        content: "This conversation belongs to Shared before cutover.",
        createdAt: 1_787_184_000_000,
      },
    ];
    const token = "personal-cutover:source:dedicated";

    const seeded = await post(personalAgent.id, "/__test/seed", {
      conversation: {
        agentId: personalAgent.id,
        channelId: personalAgent.id,
        history,
        dirty: false,
        version: 1,
      },
    });
    expect(seeded.status, await seeded.text()).toBe(200);

    const sealed = await post(personalAgent.id, "/cutover-seal", {
      operation: "cutover-seal",
      agentId: personalAgent.id,
      roomId: personalAgent.id,
      token,
      leaseMs: 60_000,
      organizationId: personalAgent.organization_id,
      userId: personalAgent.user_id,
      dedicatedAgentId: "dedicated-agent-miniflare",
    });
    const sealedBody = await sealed.text();
    expect(sealed.status, sealedBody).toBe(200);
    expect(JSON.parse(sealedBody)).toEqual({ success: true, history });

    const committed = await post(personalAgent.id, "/cutover-commit", {
      operation: "cutover-commit",
      token,
    });
    expect(committed.status, await committed.text()).toBe(200);

    const reminder = await post(personalAgent.id, "/personal-bridge", {
      operation: "personal-bridge",
      agent: personalAgent,
      rpc: {
        jsonrpc: "2.0",
        id: "telegram:reminder-after-cutover",
        method: "message.send",
        params: {
          text: "Remind me in 2 minutes to stretch",
          roomId: personalAgent.id,
          conversationId: personalAgent.id,
          clientMessageId: "telegram:reminder-after-cutover",
          platformName: "telegram",
          source: "telegram",
        },
      },
    });
    const reminderBody = await reminder.text();
    expect(reminder.status, reminderBody).toBe(409);
    expect(JSON.parse(reminderBody)).toEqual({
      success: false,
      error: "This personal Eliza is active on Dedicated.",
      code: "personal_eliza_dedicated",
      retryable: false,
    });

    const after = await post(personalAgent.id, "/history", {
      operation: "history",
      agentId: personalAgent.id,
      roomId: personalAgent.id,
    });
    const afterBody = await after.text();
    expect(after.status, afterBody).toBe(200);
    expect(JSON.parse(afterBody)).toEqual({ history });
    expect(modelRequests).toEqual([]);

    // Dedicated access withdrawn (#25146): the scoped fallback journal is a
    // separate coordinator that admits the platform-funded turn with the
    // server-owned account state while the canonical room stays sealed, and
    // it loads none of the canonical (pre-upgrade/Dedicated) history.
    const journalRoomId = "fallback:6d8f0a52-3c1e-4f8b-9a2d-1b7e5c4d3a21";
    const accountState = {
      access: "shared_fallback",
      state: "shared_active",
      reason: "subscription_payment_failed",
      dedicatedMemory: "unavailable",
      generation: 1,
      dedicatedRetainedUntil: "2026-10-27T00:00:00.000Z",
      recoveryAction: { kind: "restore_subscription", path: "/cloud/billing" },
    };
    const fallbackTurn = (state: unknown) =>
      post(`${personalAgent.id}:${journalRoomId}`, "/personal-bridge", {
        operation: "personal-bridge",
        agent: personalAgent,
        trustedAccountState: state,
        rpc: {
          jsonrpc: "2.0",
          id: "fallback-account-state",
          method: "message.send",
          params: {
            text: "What did we work on last week?",
            roomId: journalRoomId,
          },
        },
      });
    const admitted = await fallbackTurn(accountState);
    const admittedBody = await admitted.text();
    expect(admitted.status, admittedBody).toBe(200);
    const echoed = JSON.parse(
      (JSON.parse(admittedBody) as { result: { text: string } }).result.text,
    );
    expect(echoed).toEqual({ accountState, funding: "platform", history: [] });

    // The signed, expiring pay-action link crosses the boundary unchanged on
    // both the buffered and the streaming turn.
    const linked = {
      ...accountState,
      recoveryAction: {
        ...accountState.recoveryAction,
        link: {
          url: "https://cloud.example.test/api/v1/eliza/personal/recovery/eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1In0.c2ln",
          expiresAt: "2026-09-30T00:00:00.000Z",
        },
      },
    };
    const linkedTurn = await fallbackTurn(linked);
    const linkedBody = await linkedTurn.text();
    expect(linkedTurn.status, linkedBody).toBe(200);
    expect(
      JSON.parse(
        (JSON.parse(linkedBody) as { result: { text: string } }).result.text,
      ).accountState,
    ).toEqual(linked);
    const streamed = await post(
      `${personalAgent.id}:${journalRoomId}`,
      "/personal-stream",
      {
        operation: "personal-stream",
        agent: personalAgent,
        trustedAccountState: linked,
        rpc: {
          jsonrpc: "2.0",
          id: "fallback-account-state-stream",
          method: "message.send",
          params: { text: "Where is my Dedicated?", roomId: journalRoomId },
        },
      },
    );
    const streamedBody = await streamed.text();
    expect(streamed.status, streamedBody).toBe(200);
    expect(streamedBody).toContain(
      JSON.stringify({ accountState: linked, funding: "platform" }),
    );

    // Anything but the exact minimal shape is rejected at the boundary.
    for (const invalid of [
      { ...accountState, cardLast4: "4242" },
      { ...accountState, dedicatedMemory: "available" },
      {
        ...accountState,
        recoveryAction: {
          kind: "restore_subscription",
          path: "https://x.test",
        },
      },
      {
        ...linked,
        recoveryAction: {
          ...linked.recoveryAction,
          link: {
            ...linked.recoveryAction.link,
            url: `${linked.recoveryAction.link.url}?card=4242424242424242`,
          },
        },
      },
      {
        ...linked,
        recoveryAction: {
          ...linked.recoveryAction,
          link: { ...linked.recoveryAction.link, cardLast4: "4242" },
        },
      },
    ]) {
      const rejected = await fallbackTurn(invalid);
      const rejectedBody = await rejected.text();
      expect(rejected.status, rejectedBody).toBe(400);
      expect(JSON.parse(rejectedBody)).toMatchObject({
        code: "invalid_account_state",
      });
    }
    expect(modelRequests).toEqual([]);
  }, 120_000);

  test("fallback recovery seals its imported snapshot and retains admission fencing after failed import", async () => {
    if (
      process.env.DATABASE_URL &&
      !process.env.DATABASE_URL.startsWith("pglite")
    ) {
      throw new Error("Fallback recovery fixture requires isolated PGlite");
    }
    process.env.DATABASE_URL = "pglite://memory";
    const { elizaSandboxService } = await import(
      "../../shared/src/lib/services/eliza-sandbox"
    );
    const { reconcilePersonalFallbackIntoDedicated } = await import(
      "../../shared/src/lib/services/personal-dedicated-fallback-reconcile"
    );
    const agent = {
      id: "personal:fallback-recovery-workerd",
      organization_id: "fallback-organization",
      user_id: "fallback-user",
      character_id: null,
      agent_name: "Eliza",
      agent_config: { character: { name: "Eliza" } },
      execution_tier: "shared",
    };
    const roomId = "fallback:recovery-workerd";
    const room = `${agent.id}:${roomId}`;
    const history = [
      {
        id: "fallback-user-message",
        role: "user",
        content: "Retain this complete turn",
        createdAt: 1787184000000,
      },
    ];
    const seeded = await post(room, "/__test/seed", {
      conversation: {
        agentId: agent.id,
        channelId: roomId,
        history,
        dirty: false,
        version: 1,
      },
    });
    expect(seeded.status, await seeded.text()).toBe(200);
    const namespace = {
      getByName(name: string) {
        return {
          fetch: async (url: string | Request, init?: RequestInit) => {
            const request = new Request(url, init);
            const response = await post(
              name,
              new URL(request.url).pathname,
              (await request.json()) as Record<string, unknown>,
            );
            return new Response(await response.arrayBuffer(), {
              status: response.status,
              headers: Object.fromEntries(response.headers),
            });
          },
        };
      },
    };
    const fallback = {
      id: "fallback-interval",
      generation: 1,
      revision: 7,
      source_agent_id: agent.id,
      journal_room_id: roomId,
      organization_id: agent.organization_id,
      user_id: agent.user_id,
      dedicated_agent_id: "dedicated-recovery",
      state: "recovery_pending",
    } as Parameters<
      typeof reconcilePersonalFallbackIntoDedicated
    >[0]["fallback"];
    let releaseImport = () => {};
    let startedImport = () => {};
    const importing = new Promise<void>((resolve) => {
      startedImport = resolve;
    });
    const importGate = new Promise<void>((resolve) => {
      releaseImport = resolve;
    });
    const importer = spyOn(
      elizaSandboxService,
      "importCanonicalConversation",
    ).mockImplementation(async () => {
      startedImport();
      await importGate;
      return null;
    });
    const recovery = reconcilePersonalFallbackIntoDedicated({
      fallback,
      namespace,
    });
    try {
      await importing;
      expect(importer).toHaveBeenCalledWith(
        fallback.dedicated_agent_id,
        agent.organization_id,
        agent.id,
        [
          {
            sourceId: history[0].id,
            role: "user",
            text: history[0].content,
            timestamp: history[0].createdAt,
          },
        ],
      );
      const turn = () =>
        post(room, "/personal-bridge", {
          operation: "personal-bridge",
          agent,
          rpc: {
            jsonrpc: "2.0",
            id: "fallback-account-state",
            method: "message.send",
            params: { text: "arrived after snapshot", roomId },
          },
        });
      const held = await turn();
      expect(held.status, await held.text()).toBe(423);
      releaseImport();
      expect(await recovery).toEqual({
        reconciled: false,
        reason: "import_failed",
      });

      // Renew the same attempt with a short lease. Expiry must consult this
      // interval, not the already-committed original Dedicated upgrade.
      const sealPayload = {
        operation: "cutover-seal",
        agentId: agent.id,
        roomId,
        organizationId: agent.organization_id,
        userId: agent.user_id,
        dedicatedAgentId: fallback.dedicated_agent_id,
        token: `fallback-recovery:${fallback.id}:${fallback.revision}`,
        leaseMs: 1,
        fallback: { id: fallback.id, generation: 1, revision: 7, roomId },
      };
      const resealed = await post(room, "/cutover-seal", sealPayload);
      expect(resealed.status, await resealed.text()).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const readsBefore = fallbackAuthorityReads;
      fallbackResolution = "pending";
      const expired = await turn();
      expect(expired.status, await expired.text()).toBe(423);
      expect(fallbackAuthorityReads).toBeGreaterThan(readsBefore);
      // A late release cannot reopen a snapshot whose import may be in flight.
      const release = await post(room, "/cutover-release", {
        operation: "cutover-release",
        token: `fallback-recovery:${fallback.id}:${fallback.revision}`,
      });
      expect(release.status, await release.text()).toBe(409);
      const stillHeld = await turn();
      expect(stillHeld.status, await stillHeld.text()).toBe(423);
      // Reusing the token cannot renew a seal whose authority conflicts.
      fallbackResolution = "conflict";
      const conflictingRenewal = await post(room, "/cutover-seal", sealPayload);
      expect(conflictingRenewal.status, await conflictingRenewal.text()).toBe(
        423,
      );
      // Only a superseding database revision can invalidate this attempt.
      fallbackResolution = "released";
      const resumed = await turn();
      expect(resumed.status, await resumed.text()).toBe(200);
      // A database commit with a lost DO acknowledgement closes the old
      // journal permanently when its lease expires.
      const finalSeal = await post(room, "/cutover-seal", sealPayload);
      expect(finalSeal.status, await finalSeal.text()).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 10));
      fallbackResolution = "committed";
      const committed = await turn();
      expect(committed.status, await committed.text()).toBe(409);
    } finally {
      releaseImport();
      await recovery;
      importer.mockRestore();
      fallbackResolution = "pending";
    }
  }, 120_000);

  test("an evicted object reloads a checkpointed interrupted turn before admission", async () => {
    const within = async <T>(
      label: string,
      operation: Promise<T>,
    ): Promise<T> =>
      await Promise.race([
        operation,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error(`${label} timed out`)), 5_000);
        }),
      ]);
    const agent = {
      id: "agent-barge-eviction-miniflare",
      organization_id: "organization-barge-eviction",
      user_id: "user-barge-eviction",
      character_id: null,
      agent_name: "Eliza",
      agent_config: { character: { name: "Eliza" } },
      execution_tier: "shared",
    };
    const room = "room-barge-eviction-miniflare";
    const priorMessage = {
      id: "workerd-prior-history",
      role: "user",
      content: "  older retained text  ",
      createdAt: 1787184000000,
    };
    const expectedHistory = [
      priorMessage,
      { id: "workerd-interrupted-user", content: "interrupted request" },
      {
        id: "workerd-interrupted-assistant",
        content: "partial answer",
        interrupted: true,
      },
    ];
    const seeded = await post(room, "/__test/seed", {
      conversation: {
        agentId: agent.id,
        channelId: room,
        history: [priorMessage],
        dirty: false,
        version: 1,
      },
    });
    expect(seeded.status, await seeded.text()).toBe(200);

    const barged = await post(room, "/__test/barge", {
      operation: "stream",
      agent,
      rpc: {
        jsonrpc: "2.0",
        id: "barge-eviction",
        method: "message.send",
        params: { text: "interrupted request", roomId: room },
      },
    });
    expect(barged.status, await barged.text()).toBe(200);
    releaseFinalizationGate();

    const admitted = await within(
      "post-failure history",
      post(room, "/history", {
        operation: "history",
        agentId: agent.id,
        roomId: room,
      }),
    );
    const admittedBody = (await admitted.json()) as {
      history: unknown[];
    };
    expect(admitted.status).toBe(200);
    expect(admittedBody.history).toHaveLength(expectedHistory.length);
    expect(admittedBody.history).toMatchObject(expectedHistory);

    await within(
      "Durable Object eviction",
      miniflare.unsafeEvictDurableObject("", "TestSharedRuntimeConversation", {
        name: room,
        webSockets: "close",
      }),
    );
    const recovered = await post(room, "/history", {
      operation: "history",
      agentId: agent.id,
      roomId: room,
    });
    const recoveredBody = (await recovered.json()) as {
      history: unknown[];
    };
    expect(recovered.status).toBe(200);
    expect(recoveredBody.history).toHaveLength(expectedHistory.length);
    expect(recoveredBody.history).toMatchObject(expectedHistory);
    releaseFinalizationGate();
  }, 120_000);

  test("a connector turn refused by the cutover seal is a retryable hold, before and after commit", async () => {
    const { coordinateSharedBridge } = await import(
      "../../shared/src/lib/services/shared-runtime/conversation-coordinator"
    );
    const { PersonalCutoverHoldError } = await import(
      "../../shared/src/lib/services/shared-runtime/shared-runtime-errors"
    );
    const agent = {
      id: "personal:cutover-connector-hold",
      organization_id: "organization-cutover-hold",
      user_id: "user-cutover-hold",
      character_id: null,
      agent_name: "Eliza",
      agent_config: { character: { name: "Eliza" } },
      execution_tier: "shared",
    };
    const room = agent.id;
    const token = "personal-cutover:hold-source:hold-dedicated";
    // The production coordinator client reaches the same Workerd object the
    // seal was written to; only the namespace addressing is substituted.
    const namespace = {
      getByName: () => ({
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          miniflare.dispatchFetch(String(input), {
            method: init?.method,
            body: init?.body as string,
            headers: {
              "content-type": "application/json",
              "x-test-room": room,
            },
          }) as unknown as Promise<Response>,
      }),
    };
    const connectorTurn = () =>
      coordinateSharedBridge(
        agent as never,
        {
          jsonrpc: "2.0",
          id: "blooio:eliza-app:held-turn",
          method: "message.send",
          params: {
            text: "remind me to call mom",
            roomId: room,
            clientMessageId: "blooio:eliza-app:held-turn",
          },
        },
        {
          namespace: namespace as never,
          executionCtx: { waitUntil: () => undefined },
          agentKind: "personal",
        },
      );

    const seeded = await post(room, "/__test/seed", {
      conversation: {
        agentId: agent.id,
        channelId: agent.id,
        history: [],
        dirty: false,
        version: 1,
      },
    });
    expect(seeded.status, await seeded.text()).toBe(200);
    const sealed = await post(room, "/cutover-seal", {
      operation: "cutover-seal",
      agentId: agent.id,
      roomId: room,
      token,
      leaseMs: 60_000,
      organizationId: agent.organization_id,
      userId: agent.user_id,
      dedicatedAgentId: "hold-dedicated",
    });
    expect(sealed.status, await sealed.text()).toBe(200);

    // Sealed, not yet committed: a hold the connector retries shortly.
    const whileSealed = await connectorTurn().then(
      () => null,
      (error: unknown) => error,
    );
    expect(whileSealed).toBeInstanceOf(PersonalCutoverHoldError);
    expect(whileSealed).toMatchObject({
      committed: false,
      retryAfterSeconds: 1,
    });

    const committed = await post(room, "/cutover-commit", {
      operation: "cutover-commit",
      token,
    });
    expect(committed.status, await committed.text()).toBe(200);

    // Committed: still a hold, never a terminal conflict, so the retry
    // re-resolves the attested Dedicated route instead of dropping the turn.
    const afterCommit = await connectorTurn().then(
      () => null,
      (error: unknown) => error,
    );
    expect(afterCommit).toBeInstanceOf(PersonalCutoverHoldError);
    expect(afterCommit).toMatchObject({ committed: true });

    // Neither refusal admitted the turn into Shared history or inference.
    const history = await post(room, "/history", {
      operation: "history",
      agentId: agent.id,
      roomId: room,
    });
    expect(await history.json()).toEqual({ history: [] });
  }, 120_000);

  function networkFixture(
    app: NetworkAppId,
    userId = "network-continuous-user",
  ): {
    agent: import("../../shared/src/lib/services/shared-runtime/shared-runtime-agent").SharedRuntimeAgent;
    context: NetworkSharedTurnContext;
  } {
    const organizationId = "network-continuous-org";
    const agent = {
      id: personalSharedAgentId({ userId, organizationId }),
      organization_id: organizationId,
      user_id: userId,
      character_id: null,
      agent_name: "Eliza",
      agent_config: { character: { name: "Eliza", system: "Fixture" } },
      execution_tier: "shared" as const,
    };
    const binding = {
      cloudUserId: userId,
      organizationId,
      app,
      personId: "network-fixture-person",
      memberId: `${app}-fixture-member`,
    };
    return {
      agent,
      context: {
        membership: { ...binding, scopeId: networkMembershipScopeId(binding) },
        context: {
          app,
          memberId: binding.memberId,
          firstName: "Fixture",
          city: "SF",
          state: "open",
          stateUntil: null,
          facets: [],
          activeItems: null,
        },
      },
    };
  }

  test("real DO rejects forged Network scope before transport or history access", async () => {
    const { agent, context } = networkFixture("slop", "network-forgery-user");
    const room = `${agent.id}:${agent.id}`;
    const before = modelRequests.length;
    for (const forged of [
      {
        ...context,
        membership: { ...context.membership, scopeId: "forged-scope" },
      },
      { ...context, context: { ...context.context, app: "friends" } },
      networkFixture("slop", "other-user").context,
    ]) {
      for (const operation of ["personal-bridge", "personal-stream"]) {
        const response = await post(room, "/network-forged", {
          operation,
          agent,
          trustedNetworkContext: forged,
          rpc: {
            jsonrpc: "2.0",
            id: "network-transport-probe",
            method: "message.send",
            params: { text: "Fixture", roomId: agent.id },
          },
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          code: "invalid_network_scope",
        });
      }
    }
    const history = await post(room, "/history", {
      operation: "history",
      agentId: agent.id,
      roomId: agent.id,
    });
    expect(await history.json()).toEqual({ history: [] });
    expect(modelRequests.length).toBe(before);
  });

  test("Slop and Friends transport metadata keep one canonical Personal conversation", async () => {
    const slop = networkFixture("slop", "network-transport-user");
    const friends = networkFixture("friends", "network-transport-user");
    const room = `${slop.agent.id}:${slop.agent.id}`;
    const history = [
      {
        id: "existing-personal-turn",
        role: "user",
        content: "Existing Personal history",
        createdAt: 1,
      },
      {
        id: "prior-slop-turn",
        role: "user",
        content: "Prior Slop discussion",
        createdAt: 2,
      },
      {
        id: "prior-friends-turn",
        role: "user",
        content: "Prior Friends discussion",
        createdAt: 3,
      },
    ];
    await post(room, "/__test/seed", {
      conversation: {
        agentId: slop.agent.id,
        channelId: slop.agent.id,
        history,
        dirty: false,
        version: 1,
      },
    });
    for (const fixture of [slop, friends]) {
      const response = await post(room, "/network-transport-probe", {
        operation: "personal-bridge",
        agent: fixture.agent,
        trustedNetworkContext: fixture.context,
        rpc: {
          jsonrpc: "2.0",
          id: "network-transport-probe",
          method: "message.send",
          params: {
            text: "Fixture transport only",
            roomId: fixture.agent.id,
            clientMessageId: `transport-${fixture.context.membership.app}`,
          },
        },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        result: { observation: fixture.context, roomId: slop.agent.id },
      });
    }
    const result = await post(room, "/history", {
      operation: "history",
      agentId: slop.agent.id,
      roomId: slop.agent.id,
    });
    expect(await result.json()).toEqual({ history });
  });

  test("actual Shared bridge and stream replay DO receipts across Network changes without inference", async () => {
    const slop = networkFixture("slop", "network-claim-user");
    const friends = networkFixture("friends", "network-claim-user");
    const room = `${slop.agent.id}:${slop.agent.id}`;
    const channelId = sharedRuntimeRoomKey(slop.agent.id, slop.agent.id);
    const existing = [
      {
        id: "continuous-slop-history",
        role: "user" as const,
        content: "Slop history",
        createdAt: 1,
      },
      {
        id: "continuous-friends-history",
        role: "user" as const,
        content: "Friends history",
        createdAt: 2,
      },
    ];
    await post(room, "/__test/seed", {
      conversation: {
        agentId: slop.agent.id,
        channelId,
        history: existing,
        dirty: false,
        version: 1,
      },
    });
    const priorReceipt: SharedTurnTerminalResult = {
      text: "Seeded prior terminal receipt; no model completion",
      messageId: "receipt-assistant",
      userMessageId: "receipt-user",
      agentName: "Eliza",
      channelId,
      model: "seeded-receipt",
      degraded: false,
      runtime: "shared",
      transport: "shared-runtime",
    };
    let claimCalls = 0;
    let historyLoads = 0;
    let historyMerges = 0;
    const claims: SharedTurnClaimStore = {
      async claim(key, hash) {
        claimCalls++;
        const response = await post(room, "/__test/claims", {
          key,
          hash,
          seedResult: priorReceipt,
        });
        return (await response.json()) as Awaited<
          ReturnType<SharedTurnClaimStore["claim"]>
        >;
      },
      async complete() {
        throw new Error("Replay must not complete a new turn");
      },
    };
    const store: SharedRuntimeHistoryStore = {
      async load(agentId, loadedChannel) {
        historyLoads++;
        const response = await post(room, "/__test/history-store", {
          agentId,
          channelId: loadedChannel,
        });
        return (await response.json()) as typeof existing;
      },
      async merge(agentId, mergedChannel, messages) {
        historyMerges++;
        const response = await post(room, "/__test/history-store", {
          agentId,
          channelId: mergedChannel,
          messages,
        });
        return (await response.json()) as typeof existing;
      },
    };
    const chat = new SharedRuntimeChatService();
    const rpc = {
      jsonrpc: "2.0" as const,
      id: "fixture-retry",
      method: "message.send",
      params: {
        text: "Same complete user message",
        roomId: slop.agent.id,
        clientMessageId: "same-client-key",
      },
    };
    const before = modelRequests.length;
    const unavailable: NetworkSharedTurnObservation = {
      status: "unavailable",
      cloudUserId: slop.agent.user_id,
      organizationId: slop.agent.organization_id,
      reason: "private_service_unavailable",
    };
    // Each first claim seeds a terminal receipt through the production DO
    // ledger. Retry identity belongs to this conversation and submitted text;
    // the server's current Network observation is not new client input.
    for (const [index, firstContext] of [
      slop.context,
      unavailable,
      undefined,
    ].entries()) {
      const submitted = {
        ...rpc,
        params: { ...rpc.params, clientMessageId: `same-client-key-${index}` },
      };
      const options = {
        turnClaims: claims,
        historyStore: store,
        funding: "platform" as const,
      };
      const original = await chat.bridge(slop.agent, submitted, {
        ...options,
        trustedNetworkContext: firstContext,
      });
      expect(original.result).toMatchObject(priorReceipt);
      for (const trustedNetworkContext of [
        slop.context,
        unavailable,
        undefined,
        friends.context,
      ]) {
        const replayOptions = { ...options, trustedNetworkContext };
        const replay = await chat.bridge(slop.agent, submitted, replayOptions);
        expect(replay.result).toMatchObject(priorReceipt);
        const stream = await chat.stream(slop.agent, submitted, replayOptions);
        expect(stream.status).toBe(200);
        const events = (await stream.text()).split("\n\n");
        const done = events.find((event) => event.startsWith("event: done\n"));
        if (!done)
          throw new Error("Replay did not include a terminal SSE frame");
        expect(JSON.parse(done.split("data: ")[1])).toMatchObject({
          messageId: priorReceipt.messageId,
          userMessageId: priorReceipt.userMessageId,
          text: priorReceipt.text,
          fullText: priorReceipt.text,
        });
        const changed = {
          ...submitted,
          params: { ...submitted.params, text: "Changed user message" },
        };
        await expect(
          chat.bridge(slop.agent, changed, replayOptions),
        ).rejects.toMatchObject({
          name: "SharedTurnConflictError",
        });
        await expect(
          chat.stream(slop.agent, changed, replayOptions),
        ).rejects.toMatchObject({
          name: "SharedTurnConflictError",
        });
      }
    }
    const beforeInvalidScope = claimCalls;
    await expect(
      chat.bridge(
        slop.agent,
        { ...rpc, params: { ...rpc.params, roomId: "forged-room" } },
        {
          trustedNetworkContext: slop.context,
          turnClaims: claims,
          historyStore: store,
        },
      ),
    ).rejects.toMatchObject({ code: "NETWORK_SHARED_CONTEXT_SCOPE_INVALID" });
    expect(claimCalls).toBe(beforeInvalidScope);
    expect(historyLoads).toBe(0);
    expect(historyMerges).toBe(0);
    expect(await chat.getHistory(slop.agent.id, slop.agent.id, store)).toEqual(
      existing,
    );
    expect(modelRequests.length).toBe(before);
  });
  test("canonical Network delivery extends Personal history once and honors ownership fences before dispatch", async () => {
    const account = {
      userId: "continuity-user",
      organizationId: "continuity-org",
    };
    const agentId = personalSharedAgentId(account);
    const name = `${agentId}:${agentId}`;
    const oldId = legacyNetworkPersonalSharedAgentId(account);
    const original = {
      id: "original-personal-turn",
      role: "user",
      content: "Remember my existing Personal conversation.",
      createdAt: 1787184000000,
    };
    expect(
      (
        await post(name, "/__test/seed", {
          conversation: {
            agentId,
            channelId: agentId,
            history: [original],
            dirty: false,
            version: 1,
          },
        })
      ).status,
    ).toBe(200);
    const delivery = {
      project: "network",
      app: "slop",
      ...account,
      phoneNumber: "+14155550801",
      platform: "blooio",
      idempotencyKey: "owned-intro-1",
      text: "A Network intro in the same conversation.",
    };
    const payload = {
      operation: "network-delivery",
      agentId,
      roomId: agentId,
      delivery,
    };
    const first = await post(name, "/network-delivery", payload);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      ok: true,
      history: true,
      replayed: false,
      providerMessageIds: ["controlled-network-receipt"],
    });
    const replay = await post(name, "/network-delivery", payload);
    expect(await replay.json()).toMatchObject({
      ok: true,
      history: true,
      replayed: true,
    });
    expect(gatewayRequests).toHaveLength(1);
    for (const project of [undefined, "network"]) {
      const next = await post(name, "/bridge", {
        operation: "personal-bridge",
        agent: {
          id: agentId,
          user_id: account.userId,
          organization_id: account.organizationId,
          execution_tier: "shared",
          ...(project ? { project } : {}),
        },
        rpc: {
          jsonrpc: "2.0",
          id: "continuity-read",
          method: "message.send",
          params: { roomId: agentId, text: "What did we discuss?" },
        },
      });
      expect(next.status).toBe(200);
      expect(await next.json()).toMatchObject({
        result: {
          history: [original, { role: "assistant", content: delivery.text }],
        },
      });
    }
    expect(
      (
        await post(name, "/network-delivery", {
          ...payload,
          delivery: { ...delivery, text: "Changed same key" },
        })
      ).status,
    ).toBe(409);
    for (const forged of [
      { ...payload, roomId: "group:foreign" },
      { ...payload, agentId: oldId, roomId: oldId },
      { ...payload, delivery: { ...delivery, userId: "foreign-user" } },
      { ...payload, delivery: { ...delivery, organizationId: "foreign-org" } },
    ])
      expect((await post(name, "/network-delivery", forged)).status).toBe(400);
    const unsignedServiceDelivery = await post(name, "/network-delivery", {
      ...payload,
      delivery: { ...delivery, project: "eliza-app" },
    });
    expect(unsignedServiceDelivery.status).toBe(403);
    expect(await unsignedServiceDelivery.json()).toMatchObject({
      ok: false,
      code: "invalid_admission",
      retryable: false,
    });
    expect(gatewayRequests).toHaveLength(1);
    expect(
      (await post(name, "/disabled/network-delivery", payload)).status,
    ).toBe(503);
    const token = "continuity-cutover";
    expect(
      (
        await post(name, "/cutover-seal", {
          operation: "cutover-seal",
          agentId,
          roomId: agentId,
          token,
          leaseMs: 60000,
          ...account,
          dedicatedAgentId: "dedicated-continuity",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post(name, "/network-delivery", {
          ...payload,
          delivery: { ...delivery, idempotencyKey: "after-seal" },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await post(name, "/cutover-commit", {
          operation: "cutover-commit",
          token,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post(name, "/network-delivery", {
          ...payload,
          delivery: { ...delivery, idempotencyKey: "after-cutover" },
        })
      ).status,
    ).toBe(409);
    expect(gatewayRequests).toHaveLength(1);
    expect(
      (await post(name, "/delete", { operation: "delete", agentId })).status,
    ).toBe(200);
    expect((await post(name, "/network-delivery", payload)).status).toBe(410);
    expect(gatewayRequests).toHaveLength(1);
    expect(modelRequests).toEqual([]);
  }, 120_000);
  test("first handled text requires real Gateway JWT and service proof, then reuses the phone owner and canonical history", async () => {
    const path = "/api/internal/eliza-app/personal-shared/messages";
    const request = {
      messageId: "first-handled-phone",
      channel: "blooio",
      from: "+14155550802",
      to: null,
      text: "Join friends",
      transport: "imessage",
      receivedAt: 1791540000000,
    };
    const response = {
      outcome: "handled",
      replies: ["What are you looking for?"],
      replyIds: ["first-handled-output"],
      delivery: "collected",
      replyKind: "reply",
      accountEligible: true,
      reason: "join_asked",
      app: "friends",
      memberId: null,
    };
    const payload = {
      platform: "blooio",
      project: "network",
      connectorAccountId: "controlled-connector",
      phoneNumber: request.from,
      messageId: `blooio:network:${request.messageId}`,
      message: request.text,
      networkHandled: { request, response },
    };
    const count = async () =>
      (
        (await (
          await miniflare.dispatchFetch(
            "https://runtime.test/__test/phone-owner-count",
          )
        ).json()) as { calls: number }
      ).calls;
    async function submit(value = payload, jwt = gatewayJWT, sign = true) {
      const body = JSON.stringify(value);
      const proof = sign
        ? await svcSign("continuity-fixture-service-secret-0123456789", {
            method: "POST",
            path,
            id: request.messageId,
            body,
          })
        : {};
      return await miniflare.dispatchFetch(`https://runtime.test${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`,
          ...proof,
        },
        body,
      });
    }
    const before = await count();
    const sends = gatewayRequests.length;
    expect((await submit(payload, "invalid-token")).status).toBe(401);
    expect((await submit(payload, gatewayJWT, false)).status).toBe(403);
    expect(
      (await submit({ ...payload, phoneNumber: "+14155550803" })).status,
    ).toBe(403);
    expect(await count()).toBe(before);
    expect(gatewayRequests).toHaveLength(sends);
    // A separate account keeps this case independent of the earlier synthetic deletion.
    const accepted = await submit();
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    expect(await accepted.json()).toMatchObject({
      success: true,
      data: {
        account: { userId: "handled-user", organizationId: "handled-org" },
        delivery: {
          ok: true,
          history: true,
          providerMessageIds: ["controlled-network-receipt"],
        },
      },
    });
    expect((await submit()).status).toBe(200);
    expect(gatewayRequests).toHaveLength(sends + 1);
    expect(serviceAcknowledgements.at(-1)).toMatchObject({
      channel: "blooio",
      messageId: request.messageId,
      replyIds: response.replyIds,
      outcome: "accepted",
      historyRecorded: true,
    });
    const ownerId = personalSharedAgentId({
      userId: "handled-user",
      organizationId: "handled-org",
    });
    const history = await post(`${ownerId}:${ownerId}`, "/history", {
      operation: "history",
      agentId: ownerId,
      roomId: ownerId,
    });
    expect(await history.json()).toMatchObject({
      history: [
        { role: "user", content: request.text },
        { role: "assistant", content: response.replies[0] },
      ],
    });
    serviceReplyMode = "oversize";
    const bounded = {
      ...payload,
      messageId: "blooio:network:bounded-service-ack",
      networkHandled: {
        request: { ...request, messageId: "bounded-service-ack" },
        response: { ...response, replyIds: ["bounded-output"] },
      },
    };
    const boundedBody = JSON.stringify(bounded);
    const boundedProof = await svcSign(
      "continuity-fixture-service-secret-0123456789",
      { method: "POST", path, id: "bounded-service-ack", body: boundedBody },
    );
    const issue = () =>
      miniflare.dispatchFetch(`https://runtime.test${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${gatewayJWT}`,
          ...boundedProof,
        },
        body: boundedBody,
      });
    expect((await issue()).status).toBe(200);
    const afterBoundedSend = gatewayRequests.length;
    serviceReplyMode = "redirect";
    expect((await issue()).status).toBe(200);
    expect(modelRequests).toEqual([]);
    serviceReplyMode = "accepted";
    expect((await issue()).status).toBe(200);
    expect(gatewayRequests).toHaveLength(afterBoundedSend);
    const calls = await count();
    const policy = {
      ...payload,
      messageId: `blooio:network:ineligible-handled`,
      networkHandled: {
        request: { ...request, messageId: "ineligible-handled" },
        response: {
          ...response,
          accountEligible: false,
          replyKind: "compliance",
          reason: "under_age",
          replyIds: ["policy-output"],
        },
      },
    };
    const body = JSON.stringify(policy);
    const signed = await svcSign(
      "continuity-fixture-service-secret-0123456789",
      { method: "POST", path, id: "ineligible-handled", body },
    );
    const policyAck = await miniflare.dispatchFetch(
      `https://runtime.test${path}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${gatewayJWT}`,
          ...signed,
        },
        body,
      },
    );
    expect(policyAck.status).toBe(200);
    expect(await policyAck.json()).toMatchObject({
      data: { delivery: { ok: true, history: false } },
    });
    expect(await count()).toBe(calls);
    expect(modelRequests).toEqual([]);
  }, 120000);
  test("canonical eliza-app handled proof reaches its delivery verifier and records history once", async () => {
    // The legacy project:"network" case above sends no canonical admission
    // envelope. This separate owned UUID fixture exercises the real signed
    // eliza-app route -> DO super.fetch boundary; DB/HTTP stubs remain scoped
    // to this Workerd unit harness, not genuine PG or deployed acceptance.
    const path = "/api/internal/eliza-app/personal-shared/messages";
    const account = {
      userId: "00000000-0000-4000-8000-000000000001",
      organizationId: "00000000-0000-4000-8000-000000000002",
    };
    const request = {
      messageId: "canonical-owned-help",
      channel: "blooio",
      from: "+14155550805",
      to: null,
      text: "help",
      transport: "sms",
      receivedAt: Date.now(),
    };
    const payload = {
      platform: "blooio",
      project: "eliza-app",
      connectorAccountId: "+14155550999",
      phoneNumber: request.from,
      messageId: `blooio:eliza-app:${request.messageId}`,
      message: request.text,
      transport: request.transport,
      networkHandled: {
        request,
        response: {
          outcome: "handled",
          replies: ["Canonical owned help reply."],
          replyIds: ["canonical-owned-output"],
          delivery: "collected",
          replyKind: "compliance",
          accountEligible: true,
          reason: "help",
          app: null,
          memberId: null,
        },
      },
    };
    async function submit<
      T extends { networkHandled: { request: { messageId: string } } },
    >(value: T | typeof payload = payload, jwt = gatewayJWT, signed = true) {
      const body = JSON.stringify(value);
      const proof = signed
        ? await svcSign("continuity-fixture-service-secret-0123456789", {
            method: "POST",
            path,
            id: value.networkHandled.request.messageId,
            body,
          })
        : {};
      return await miniflare.dispatchFetch(`https://runtime.test${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`,
          ...proof,
        },
        body,
      });
    }
    const sends = gatewayRequests.length;
    const acknowledgements = serviceAcknowledgements.length;
    expect((await submit(payload, "invalid-token")).status).toBe(401);
    expect((await submit(payload, gatewayJWT, false)).status).toBe(403);
    expect(
      (await submit({ ...payload, phoneNumber: "+14155550806" })).status,
    ).toBe(403);
    expect(gatewayRequests).toHaveLength(sends);
    expect(serviceAcknowledgements).toHaveLength(acknowledgements);
    const accepted = await submit();
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    expect(await accepted.json()).toMatchObject({
      success: true,
      data: {
        account,
        delivery: {
          ok: true,
          history: true,
          providerMessageIds: ["controlled-network-receipt"],
        },
      },
    });
    expect((await submit()).status).toBe(200);
    expect(gatewayRequests).toHaveLength(sends + 1);
    expect(gatewayRequests.at(-1)).toMatchObject({
      project: "eliza-app",
      phoneNumber: request.from,
      connectorAccountId: payload.connectorAccountId,
      text: payload.networkHandled.response.replies[0],
    });
    expect(gatewayRequests.at(-1)?.app).toBeUndefined();
    // The harness outbound boundary validates the real service HMAC first.
    expect(serviceAcknowledgements.at(-1)).toMatchObject({
      channel: "blooio",
      messageId: request.messageId,
      replyIds: payload.networkHandled.response.replyIds,
      providerMessageIds: ["controlled-network-receipt"],
      outcome: "accepted",
      historyRecorded: true,
    });
    const agentId = personalSharedAgentId(account);
    const history = await post(`${agentId}:${agentId}`, "/history", {
      operation: "history",
      agentId,
      roomId: agentId,
    });
    const recorded = (await history.json()) as { history: unknown[] };
    expect(recorded.history).toHaveLength(2);
    // The provider fixture's fixed acceptedAt predates this inbound clock;
    // this regression proves exact membership and one-time persistence.
    expect(recorded.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "user",
          content: request.text,
          channel: "sms",
        }),
        expect.objectContaining({
          role: "assistant",
          content: payload.networkHandled.response.replies[0],
        }),
      ]),
    );
    // A verified direct profile read carries its own bubble through the same
    // account owner. Earlier SMS and compliance deliveries stay unthreaded.
    expect(gatewayRequests.at(-1)?.networkReplyTo).toBeUndefined();
    const profile = {
      ...request,
      messageId: "owned-profile-8u1b4n7",
      transport: "imessage",
      to: payload.connectorAccountId,
      text: "SHOW MY NETWORK PROFILE",
    };
    const question = {
      ...payload,
      message: profile.text,
      messageId: `blooio:eliza-app:${profile.messageId}`,
      transport: profile.transport,
      networkHandled: {
        request: profile,
        response: {
          ...payload.networkHandled.response,
          replyKind: "reply",
          reason: "profile_read",
          replies: ["A verified response."],
          replyIds: ["profile-response"],
        },
      },
    };
    const answered = await submit(question);
    expect(answered.status, await answered.clone().text()).toBe(200);
    expect((await submit(question)).status).toBe(200);
    expect(gatewayRequests).toHaveLength(sends + 2);
    expect(gatewayRequests.at(-1)).toMatchObject({
      networkReplyTo: profile.messageId,
      phoneNumber: request.from,
      connectorAccountId: payload.connectorAccountId,
    });
    const quietRequest = {
      ...profile,
      messageId: "owned-silent",
      text: "Any matches?",
    };
    const quiet = {
      ...question,
      message: quietRequest.text,
      messageId: `blooio:eliza-app:${quietRequest.messageId}`,
      networkHandled: {
        request: quietRequest,
        response: {
          ...question.networkHandled.response,
          reason: "join_asked",
          replies: [],
          replyIds: [],
        },
      },
    };
    for (let i = 0; i < 2; i++) {
      const silent = await submit(quiet);
      expect(silent.status, await silent.clone().text()).toBe(200);
      expect(await silent.json()).toMatchObject({
        data: {
          delivery: {
            providerMessageIds: [],
            history: false,
          },
        },
      });
    }
    expect(gatewayRequests).toHaveLength(sends + 2);
    expect(serviceAcknowledgements.at(-1)).toMatchObject({
      messageId: quietRequest.messageId,
      replyIds: [],
      providerMessageIds: [],
      historyRecorded: false,
    });
    // An ambiguous provider result may be reconciled by this room only.
    // A second HTTP request with no admission must never become a recovery.
    const lostId = "owned-lost-receipt";
    const lost = {
      ...question,
      messageId: `blooio:eliza-app:${lostId}`,
      networkHandled: {
        request: { ...profile, messageId: lostId },
        response: {
          ...question.networkHandled.response,
          replyIds: ["lost-reply"],
        },
      },
    };
    const paths: Array<{ path: string; abandonUnclaimed: boolean }> = [];
    const runAlarm = async () =>
      (await post(`${agentId}:${agentId}`, "/__test/network-alarm", {})).json();
    gatewayDown = paths;
    try {
      expect((await submit(lost)).status).toBe(202);
      expect((await submit(lost, gatewayJWT, false)).status).toBe(403);
      expect(await runAlarm()).toMatchObject({ active: true });
      expect(paths.map((p) => p.path)).toEqual([
        "/internal/deliver",
        "/internal/deliver/receipt",
      ]);
    } finally {
      gatewayDown = null;
    }
    const beforeAck = serviceAcknowledgements.length;
    serviceReplyMode = "redirect";
    try {
      expect(await runAlarm()).toMatchObject({ active: false, acks: 1 });
    } finally {
      serviceReplyMode = "accepted";
    }
    const afterRead = gatewayRequests.length;
    expect(await runAlarm()).toMatchObject({ active: false, acks: 0 });
    expect(serviceAcknowledgements.length).toBeGreaterThan(beforeAck);
    expect(serviceAcknowledgements.at(-1)).toMatchObject({
      messageId: lostId,
      historyRecorded: true,
    });
    expect(gatewayRequests).toHaveLength(afterRead);
    expect((await submit(lost)).status).toBe(200);
    expect(gatewayRequests).toHaveLength(afterRead);
    expect(modelRequests).toEqual([]);
  }, 120_000);
  test("a legacy dispatching intent without dispatchedAt keeps the claim grace window", async () => {
    const account = {
      userId: "legacy-intent-user",
      organizationId: "legacy-intent-org",
    };
    const agentId = personalSharedAgentId(account);
    const name = `${agentId}:${agentId}`;
    await post(name, "/__test/seed", {
      conversation: {
        agentId,
        channelId: agentId,
        history: [],
        dirty: false,
        version: 1,
      },
    });
    const payload = {
      operation: "network-delivery",
      agentId,
      roomId: agentId,
      delivery: {
        project: "network",
        app: "slop",
        ...account,
        phoneNumber: "+14155550803",
        platform: "blooio",
        idempotencyKey: "legacy-dispatching-intent",
        text: "Legacy intro.",
      },
    };
    const calls: Array<{ path: string; abandonUnclaimed: boolean }> = [];
    gatewayDown = calls;
    try {
      expect((await post(name, "/network-delivery", payload)).status).toBe(202);
      const migrated = await post(name, "/__test/legacy-intents", {});
      expect(await migrated.json()).toEqual({ success: true });
      const recovery = await post(name, "/network-delivery", payload);
      expect(recovery.status).toBe(202);
      expect(await recovery.json()).toMatchObject({ error: "unknown" });
      // The alarm may add plain receipt reads; none may abandon the claim.
      expect(calls[0]).toEqual({
        path: "/internal/deliver",
        abandonUnclaimed: false,
      });
      expect(calls.slice(1).length).toBeGreaterThan(0);
      expect(calls.filter((call) => call.abandonUnclaimed)).toEqual([]);
    } finally {
      gatewayDown = null;
    }
  }, 120000);
  test("a retryable gateway refusal leaves the delivery sendable on retry", async () => {
    const account = {
      userId: "retryable-refusal-user",
      organizationId: "retryable-refusal-org",
    };
    const agentId = personalSharedAgentId(account);
    const name = `${agentId}:${agentId}`;
    await post(name, "/__test/seed", {
      conversation: {
        agentId,
        channelId: agentId,
        history: [],
        dirty: false,
        version: 1,
      },
    });
    const payload = {
      operation: "network-delivery",
      agentId,
      roomId: agentId,
      delivery: {
        project: "network",
        app: "slop",
        ...account,
        phoneNumber: "+14155550804",
        platform: "blooio",
        idempotencyKey: "retryable-gateway-refusal",
        text: "An intro sent during a gateway store outage.",
      },
    };
    const before = gatewayRequests.length;
    gatewayMode = "store_down";
    try {
      const first = await post(name, "/network-delivery", payload);
      expect(first.status).toBe(503);
      expect(await first.json()).toMatchObject({ ok: false, retryable: true });
    } finally {
      gatewayMode = "accepted";
    }
    const retry = await post(name, "/network-delivery", payload);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ ok: true });
    expect(gatewayRequests.length - before).toBe(1);
  }, 120000);
  test("personal alarm on an evicted prepared intent releases NETWORK_DELIVERY_ACTIVE_KEY without dispatching", async () => {
    const account = {
      userId: "00000000-0000-4000-8000-000000000044",
      organizationId: "00000000-0000-4000-8000-000000000045",
    };
    const agentId = personalSharedAgentId(account);
    const name = `${agentId}:${agentId}`;
    await post(name, "/__test/seed", {
      conversation: {
        agentId,
        channelId: agentId,
        history: [],
        dirty: false,
        version: 1,
      },
    });
    const delivery = {
      project: "eliza-app",
      connectorAccountId: "+14155550009",
      app: "ntwrk",
      ...account,
      phoneNumber: "+14155550844",
      platform: "blooio",
      idempotencyKey: "network:handled:blooio:evicted-prepared-msg",
      text: "Prepared before eviction.",
      inbound: {
        id: "blooio:eliza-app:evicted-prepared-msg",
        text: "hello",
        createdAt: 1_700_000_000_000,
        transport: "imessage",
      },
      handled: {
        messageId: "evicted-prepared-msg",
        replyIds: ["reply-evicted-1"],
      },
    };
    const digest = async (value: string) =>
      [
        ...new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(value),
          ),
        ),
      ]
        .map((x) => x.toString(16).padStart(2, "0"))
        .join("");
    const key = `network-delivery:${await digest(delivery.idempotencyKey)}`;
    const hash = await digest(
      JSON.stringify([
        agentId,
        delivery.project,
        delivery.app,
        delivery.userId,
        delivery.organizationId,
        delivery.phoneNumber,
        delivery.platform,
        delivery.idempotencyKey,
        delivery.text,
        [delivery.inbound.id, delivery.inbound.text],
        [delivery.handled.messageId, delivery.handled.replyIds],
        null,
        delivery.connectorAccountId,
        delivery.inbound.transport,
      ]),
    );
    await post(name, "/__test/seed-prepared-intent", {
      key,
      intent: {
        hash,
        providerKey: `network:personal:${agentId.slice(9)}:${await digest(delivery.idempotencyKey)}`,
        state: "prepared",
        delivery,
        inbound: delivery.inbound,
      },
    });
    const beforeGateway = gatewayRequests.length;
    const alarmResult = (await (
      await post(name, "/__test/network-alarm", {})
    ).json()) as { active: boolean; acks: number };
    expect(alarmResult.active).toBe(false);
    expect(gatewayRequests).toHaveLength(beforeGateway);

    // Room is no longer wedged: a subsequent delivery succeeds instead of 423 delivery_pending.
    const nextDelivery = await post(name, "/network-delivery", {
      operation: "network-delivery",
      agentId,
      roomId: agentId,
      delivery: {
        project: "network",
        app: "ntwrk",
        ...account,
        phoneNumber: "+14155550844",
        platform: "blooio",
        idempotencyKey: "network:after-evicted-prepared",
        text: "Room unwedged cleanly.",
      },
    });
    expect(nextDelivery.status).toBe(200);
    expect(await nextDelivery.json()).toMatchObject({ ok: true });
  }, 120000);
});
