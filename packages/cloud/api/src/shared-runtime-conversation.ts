import {
  type NetworkAdmissionEnvelope,
  networkAccountMatchesPolicy,
  networkPolicyAllowsPhone,
  parseNetworkAdmissionPolicy,
  type VerifiedNetworkAdmission,
  verifyNetworkAdmissionEnvelope,
  verifyNetworkHandledEnvelope,
  verifyNetworkServiceDeliveryEnvelope,
} from "@elizaos/cloud-shared/lib/services/shared-runtime/network-shared-admission";
import {
  isCanonicalPersonalSharedAgent,
  personalSharedAgentId,
} from "@elizaos/cloud-shared/lib/services/shared-runtime/personal-shared-identity";
import { observeOwnerCapture } from "@elizaos/cloud-shared/lib/services/shared-runtime/shared-owner-model-capture";
import {
  cleanupDueOwnerCaptures,
  listOwnerCaptureReservations,
  parseOwnerCapturePolicy,
  readEncryptedOwnerCapture,
  reserveOwnerModelCapture,
} from "@elizaos/cloud-shared/lib/services/shared-runtime/shared-owner-model-capture-store";
import { sharedRuntimeConversationRoomId } from "@elizaos/cloud-shared/lib/services/shared-runtime/shared-runtime-storage-identity";
import { isImessageQuestion } from "@elizaos/contracts/imessage-reaction";
import { ChannelType } from "@elizaos/core";
import { parseApprovedRelayPhotos } from "@elizaos/plugin-network/contract";

/**
 * Strongly ordered conversation state for shared-runtime agent turns.
 *
 * One Durable Object is addressed per agent room. Its local storage is the
 * request-path source of truth; Postgres is read only for one-time migration
 * and updated asynchronously as a recoverable reporting/backup mirror.
 */

import {
  CloudApnsProvider,
  resolveCloudApnsConfig,
} from "@elizaos/cloud-shared/lib/mobile-push/apns-provider";
import {
  MAX_MOBILE_PUSH_TOKEN_CHARACTERS,
  type MobilePushMessage,
  type MobilePushPlatform,
  type MobilePushTokenRecord,
} from "@elizaos/cloud-shared/lib/mobile-push/types";
import { acceptedNetworkGatewayReceipt } from "@elizaos/cloud-shared/lib/network/gateway-delivery-receipt";
import type { BridgeRequest } from "@elizaos/cloud-shared/lib/services/eliza-sandbox";
import {
  hydrationSettledWithin,
  SHARED_TURN_HYDRATION_WAIT_MS,
} from "@elizaos/cloud-shared/lib/services/shared-runtime/bounded-hydration";
import type { CachedAgentSandbox } from "@elizaos/cloud-shared/lib/services/shared-runtime/cached-agent-dates";
import type {
  SharedCutoverSeal,
  SharedNetworkDelivery,
} from "@elizaos/cloud-shared/lib/services/shared-runtime/conversation-coordinator";
import {
  networkSharedTurnMatches,
  parseNetworkSharedTurnContext,
} from "@elizaos/cloud-shared/lib/services/shared-runtime/network-shared-context";
import { parsePersonalSharedFallbackAccountState } from "@elizaos/cloud-shared/lib/services/shared-runtime/personal-fallback-account-state";
import { personalSharedProjectScope } from "@elizaos/cloud-shared/lib/services/shared-runtime/personal-shared-identity";
import type {
  SharedRuntimeChannel,
  SharedTurnMessage,
} from "@elizaos/cloud-shared/lib/services/shared-runtime/run-shared-agent-turn";
import type { SharedRuntimeAgent } from "@elizaos/cloud-shared/lib/services/shared-runtime/shared-runtime-agent";
import { parseSharedRuntimeChannel } from "@elizaos/cloud-shared/lib/services/shared-runtime/shared-runtime-channel";
import type {
  SharedRuntimeHistoryStore,
  SharedTurnClaimStore,
  SharedTurnTerminalResult,
} from "@elizaos/cloud-shared/lib/services/shared-runtime/shared-runtime-chat";
import { SharedRuntimeTurnError } from "@elizaos/cloud-shared/lib/services/shared-runtime/shared-runtime-errors";
import { mergeSharedRuntimeHistoryMessages } from "@elizaos/cloud-shared/lib/services/shared-runtime/shared-runtime-history-policy";
import { sharedRuntimeRoomKey } from "@elizaos/cloud-shared/lib/services/shared-runtime/shared-runtime-room-identity";
import type { AppEnv } from "@elizaos/cloud-shared/types/cloud-worker-env";
import { NetworkServiceClient } from "@elizaos/plugin-network/client";
import { svcSign } from "@elizaos/plugin-network/svc-auth";

const RELEASE_QUEUE_BEFORE_BODY_HEADER = "X-Eliza-Release-Coordinator-Queue";

// The agent row crosses the Durable Object boundary as JSON, so its Drizzle
// `Date` columns arrive as ISO strings; `handle` rehydrates them before any
// service consumes the row (the CONVERSATIONS-500 defect class).
type ConversationRequest =
  | {
      operation: "network-delivery";
      reconcileOnly?: true;
      agentId: string;
      roomId: string;
      delivery: SharedNetworkDelivery;
      trustedNetworkAdmission?: NetworkAdmissionEnvelope;
      trustedNetworkServiceDelivery?: NetworkAdmissionEnvelope;
    }
  | {
      operation: "bridge";
      agent: CachedAgentSandbox;
      rpc: BridgeRequest;
      traceId?: string;
      trustedMessageRole?: "system";
      trustedHistoryCutoffAt?: number;
      transientInput?: true;
      trustedUserUtterance?: string;
      channel?: SharedRuntimeChannel;
    }
  | {
      operation: "personal-bridge";
      agent: SharedRuntimeAgent;
      rpc: BridgeRequest;
      traceId?: string;
      trustedMessageRole?: "system";
      trustedHistoryCutoffAt?: number;
      transientInput?: true;
      trustedUserUtterance?: string;
      channel?: SharedRuntimeChannel;
      trustedAccountState?: unknown;
      trustedNetworkContext?: unknown;
      trustedNetworkTurn?: unknown;
      trustedNetworkAdmission?: NetworkAdmissionEnvelope;
    }
  | {
      operation: "stream";
      agent: CachedAgentSandbox;
      rpc: BridgeRequest;
      traceId?: string;
      trustedMessageRole?: "system";
      trustedHistoryCutoffAt?: number;
      transientInput?: true;
      trustedUserUtterance?: string;
      channel?: SharedRuntimeChannel;
    }
  | {
      operation: "personal-stream";
      agent: SharedRuntimeAgent;
      rpc: BridgeRequest;
      traceId?: string;
      trustedMessageRole?: "system";
      trustedHistoryCutoffAt?: number;
      transientInput?: true;
      trustedUserUtterance?: string;
      channel?: SharedRuntimeChannel;
      trustedAccountState?: unknown;
      trustedNetworkContext?: unknown;
      trustedNetworkTurn?: unknown;
      trustedNetworkAdmission?: NetworkAdmissionEnvelope;
    }
  | {
      operation: "prewarm";
      agentId: string;
      roomId: string;
      startEmpty?: boolean;
    }
  | { operation: "history"; agentId: string; roomId: string }
  | {
      operation: "lifecycle";
      agentId: string;
      roomId: string;
      event: { id: string; content: string; createdAt: number };
    }
  | { operation: "push-list"; agentId: string }
  | {
      operation: "push-register";
      agentId: string;
      platform: MobilePushPlatform;
      token: string;
    }
  | { operation: "push-unregister"; agentId: string; token: string }
  | { operation: "push-dispatch"; agentId: string; message: MobilePushMessage }
  | {
      operation: "cutover-seal";
      fallback?: SharedCutoverSeal["fallback"];
      agentId: string;
      roomId: string;
      token: string;
      leaseMs: number;
      organizationId: string;
      userId: string;
      dedicatedAgentId: string;
    }
  | { operation: "cutover-release"; token: string }
  | { operation: "cutover-commit"; token: string }
  | {
      operation: "provisional-convergence-reserve";
      agentId: string;
      token: string;
      holderId: string;
      leaseMs: number;
    }
  | {
      operation: "provisional-convergence-seal";
      agentId: string;
      token: string;
      holderId: string;
      targetAgentId: string;
      targetUserId: string;
      targetOrganizationId: string;
      leaseMs: number;
    }
  | {
      operation: "provisional-convergence-import";
      agentId: string;
      token: string;
      holderId: string;
      history: SharedTurnMessage[];
    }
  | {
      operation: "provisional-convergence-alias";
      token: string;
      targetAgentId: string;
      targetUserId: string;
      targetOrganizationId: string;
    }
  | {
      operation: "provisional-convergence-release";
      token: string;
      holderId: string;
    }
  | { operation: "delete"; agentId: string };

interface NetworkDeliveryIntent {
  hash: string;
  providerKey: string;
  /** Persisted at first admission. Old receipts keep the original unthreaded body. */
  networkReplyTo?: string;
  state:
    | "prepared"
    | "dispatching"
    | "unknown"
    | "accepted"
    | "complete"
    | "rejected";
  delivery: SharedNetworkDelivery;
  inbound?: SharedNetworkDelivery["inbound"];
  receipt?: { providerMessageIds: string[]; acceptedAt: string };
  serviceReceiptPending?: boolean;
  refusal?: { error: "opted_out" | "rejected"; retryable: boolean };
  /** When the first gateway send started; recovery waits out the claim window. */
  dispatchedAt?: number;
}
const NETWORK_DELIVERY_ACK_KEY = "network-delivery-ack-pending";
const NETWORK_DELIVERY_ACTIVE_KEY = "network-delivery-active";
const NETWORK_DELIVERY_PREFIX = "network-delivery:";

interface StoredConversation {
  agentId: string;
  channelId: string;
  history: SharedTurnMessage[];
  recall?: SharedTurnMessage[];
  dirty: boolean;
  version: number;
}

const CONVERSATION_KEY = "conversation";
const HISTORY_ARCHIVE_PREFIX = "history-archive:";
const HISTORY_ARCHIVE_BODY_PREFIX = "history-archive-body:";
const HISTORY_ARCHIVE_CHUNK_BYTES = 256_000;
const CUTOVER_SEAL_KEY = "personal-cutover-seal";
/**
 * Verified account behind a rowless Personal Shared room. Its id is a one-way
 * hash of the account, so keep-warm learns the owning organization here to warm
 * organization-scoped turn gates without a UUID repository lookup.
 */
const PERSONAL_OWNER_KEY = "personal-owner";

interface StoredPersonalOwner {
  organizationId: string;
  userId: string;
}
const PROVISIONAL_CONVERGENCE_SEAL_KEY =
  "personal-provisional-convergence-seal";
const PROVISIONAL_CONVERGENCE_RESERVATION_KEY =
  "personal-provisional-convergence-reservation";
const PROVISIONAL_CONVERGENCE_ALIAS_KEY =
  "personal-provisional-convergence-alias";
const PROVISIONAL_CONVERGENCE_IMPORT_PREFIX =
  "personal-provisional-convergence-import:";
const RETRY_DELAY_MS = 30_000;
/**
 * After this long, receipt recovery may ask the gateway to close a delivery it
 * never claimed. Longer than the gateway's 60 s dispatch claim plus the 10 s
 * request timeout, so a slow first send is not closed while still in flight.
 */
const NETWORK_DELIVERY_UNCLAIMED_GRACE_MS = 120_000;
const MOBILE_PUSH_TOKENS_KEY = "mobile-push-tokens";
const MAX_MOBILE_PUSH_TOKENS = 32;
const MOBILE_PUSH_DELIVERY_LEDGER_KEY = "mobile-push-delivery-ledger";
const MAX_MOBILE_PUSH_DELIVERY_LEDGER_ENTRIES = 128;
const MOBILE_PUSH_PENDING_RETRY_MS = 2 * 60 * 1000;

interface MobilePushDeliveryLedgerEntry {
  status: "pending" | "retryable" | "accepted";
  acceptedTokens: string[];
  updatedAt: number;
}

async function mobilePushLedgerDigest(value: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

/**
 * Retention lifecycle (#17006). The single DO alarm is multiplexed across two
 * persisted deadlines: `mirrorRetryAt` (re-run a failed Postgres mirror) and
 * `idleExpiryAt` (drop a mirror-confirmed conversation window after the room
 * has been idle). Expiry never deletes an unmirrored (`dirty`) snapshot and
 * never runs for `personal:` rooms, whose `history-archive:*` keys exist only
 * in DO storage — deleting those would be lossy. A deletion tombstone written
 * by the `delete` operation fences every later save, hydration, alarm, and
 * late mirror so a purged agent's content cannot be resurrected.
 */
const ALARM_DEADLINES_KEY = "alarm-deadlines";
const DELETION_TOMBSTONE_KEY = "deletion-tombstone";
const IDLE_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Backstop for a stalled streaming client (#17006): if the response body
 * makes no progress for this long, the upstream reader is canceled (fencing
 * the old turn) and room serialization is released.
 */
const STREAM_STALL_TIMEOUT_MS = 120_000;
/** Snapshot cache bound only; omitted messages are archived and reloaded losslessly. */
const MAX_SNAPSHOT_MESSAGES = 40;

interface StoredAlarmDeadlines {
  networkDeliveryRetryAt?: number;
  networkDeliveryAckRetryAt?: number;
  mirrorRetryAt?: number;
  idleExpiryAt?: number;
  ownerCaptureCleanupAt?: number;
}

interface StoredDeletionTombstone {
  agentId: string;
  deletedAt: number;
}

interface StoredCutoverSeal {
  fallback?: SharedCutoverSeal["fallback"];
  token: string;
  expiresAt: number;
  committed: boolean;
  organizationId?: string;
  userId?: string;
  sourceAgentId?: string;
  dedicatedAgentId?: string;
  recoveryBlocked?: true;
}

interface StoredProvisionalConvergenceSeal {
  token: string;
  holderIds: string[];
  targetAgentId: string;
  targetUserId: string;
  targetOrganizationId: string;
  expiresAt: number;
}

interface StoredProvisionalConvergenceReservation {
  token: string;
  holderIds: string[];
  expiresAt: number;
}

interface StoredProvisionalConvergenceAlias {
  token: string;
  targetAgentId: string;
  targetUserId: string;
  targetOrganizationId: string;
}

/**
 * Durable claim ledger for client-keyed turns (#18045), stored as one bounded
 * value. The room queue fully serializes turns, so read-modify-write is safe.
 * Bounds keep the value under the storage limit; an evicted claim degrades to
 * a fresh execution whose deterministic billing identities still dedupe the
 * charge at the admission gate.
 */
const TURN_CLAIMS_KEY = "turn-claims";
// ponytail: single bounded value = ~32-turn replay window; per-claim rows if a room ever needs more.
const MAX_TURN_CLAIMS = 32;
const MAX_TURN_CLAIMS_BYTES = 256_000;

interface StoredTurnClaim {
  key: string;
  hash: string;
  result?: SharedTurnTerminalResult;
}

function boundTurnClaims(claims: StoredTurnClaim[]): StoredTurnClaim[] {
  let bounded = claims.slice(-MAX_TURN_CLAIMS);
  while (
    bounded.length > 1 &&
    new TextEncoder().encode(JSON.stringify(bounded)).length >
      MAX_TURN_CLAIMS_BYTES
  ) {
    bounded = bounded.slice(1);
  }
  return bounded;
}

/**
 * SQLite-backed Durable Object storage rejects values over 2 MiB. The hot
 * snapshot therefore keeps only complete messages that fit its byte budget;
 * every omitted message is archived losslessly under separate keys.
 */
const MAX_SNAPSHOT_BYTES = 1_500_000;

function snapshotBytes(history: SharedTurnMessage[]): number {
  return new TextEncoder().encode(JSON.stringify(history)).length;
}

function boundSnapshotHistory(
  history: SharedTurnMessage[],
): SharedTurnMessage[] {
  let bounded = history;
  while (bounded.length > 1 && snapshotBytes(bounded) > MAX_SNAPSHOT_BYTES) {
    bounded = bounded.slice(1);
  }
  if (bounded.length === 1 && snapshotBytes(bounded) > MAX_SNAPSHOT_BYTES) {
    bounded = [];
  }
  return bounded;
}

interface ChunkedArchivedMessage {
  kind: "chunked-history-message";
  chunkCount: number;
}

function isChunkedArchivedMessage(
  value: SharedTurnMessage | ChunkedArchivedMessage,
): value is ChunkedArchivedMessage {
  return "kind" in value && value.kind === "chunked-history-message";
}

function archiveMessageKey(message: SharedTurnMessage): string {
  const identity =
    message.id ??
    `${message.role}:${message.createdAt ?? 0}:${message.content}`;
  let hash = 2166136261;
  for (let index = 0; index < identity.length; index += 1) {
    hash ^= identity.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${HISTORY_ARCHIVE_PREFIX}${(message.createdAt ?? 0)
    .toString()
    .padStart(16, "0")}:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

class ConversationCacheWarmingError extends Error {
  constructor() {
    super("Conversation cache is warming. Retry shortly.");
    this.name = "ConversationCacheWarmingError";
  }
}

export class SharedRuntimeConversation {
  private readonly state: DurableObjectState;
  private readonly env: AppEnv["Bindings"];
  private conversation: StoredConversation | null | undefined;
  private readonly pendingHistory = new Map<string, SharedTurnMessage[]>();
  private pendingHistoryCheckpoint: Promise<void> = Promise.resolve();
  private hydration: Promise<void> | undefined;
  private personalOwnerRecord: StoredPersonalOwner | null | undefined;
  private prewarmReady = false;
  private prewarm: Promise<void> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private mirrorQueue: Promise<void> = Promise.resolve();
  private alarmMutationQueue: Promise<void> = Promise.resolve();
  private mobilePushLedgerQueue: Promise<void> = Promise.resolve();
  private apnsProvider: CloudApnsProvider | undefined;
  private readonly activeMobilePushDispatches = new Map<
    string,
    Promise<void>
  >();
  // Instance field rather than a direct constant read so the deterministic
  // unit harness can shorten the stall window without a real two-minute wait.
  private streamStallTimeoutMs = STREAM_STALL_TIMEOUT_MS;

  constructor(state: DurableObjectState, env: AppEnv["Bindings"]) {
    this.state = state;
    this.env = env;
  }

  private async runWithBindings<T>(fn: () => Promise<T>): Promise<T> {
    const [{ runWithDbCacheAsync }, { runWithCloudBindingsAsync }] =
      await Promise.all([
        import("@elizaos/cloud-shared/db/client"),
        import("@elizaos/cloud-shared/lib/runtime/cloud-bindings"),
      ]);
    return await runWithCloudBindingsAsync(this.env, async () =>
      runWithDbCacheAsync(fn),
    );
  }

  private async loadConversation(
    agentId: string,
    channelId: string,
    startEmpty: boolean,
  ): Promise<StoredConversation> {
    if (this.conversation) return this.conversation;
    if (this.conversation === undefined) {
      this.conversation =
        (await this.state.storage.get<StoredConversation>(CONVERSATION_KEY)) ??
        null;
    }
    if (this.conversation) return this.conversation;

    // A personal identity has no sandbox-era Postgres history to migrate. Its
    // Durable Object is born on first contact, so delaying that first reply for
    // a mirror read would turn a successful Telegram webhook into silent loss.
    if (startEmpty) {
      this.conversation = {
        agentId,
        channelId,
        history: [],
        dirty: false,
        version: 0,
      };
      await this.state.storage.put(CONVERSATION_KEY, this.conversation);
      return this.conversation;
    }

    if (!this.hydration) {
      this.hydration = this.runWithBindings(async () => {
        const { sharedRuntimeHistoryRepository } = await import(
          "@elizaos/cloud-shared/db/repositories/shared-runtime-history"
        );
        const history = await sharedRuntimeHistoryRepository.get(
          agentId,
          channelId,
        );
        const retained = boundSnapshotHistory(
          history.slice(-MAX_SNAPSHOT_MESSAGES),
        );
        const retainedKeys = new Set(retained.map(archiveMessageKey));
        for (const message of history) {
          if (!retainedKeys.has(archiveMessageKey(message))) {
            await this.archiveMessage(message);
          }
        }
        this.conversation = {
          agentId,
          channelId,
          history: retained,
          dirty: false,
          version: 0,
        };
        await this.state.storage.put(CONVERSATION_KEY, this.conversation);
      })
        .catch(async (error) => {
          // error-policy:J7 a failed migration leaves the request fail-closed;
          // a later retry starts a fresh hydration instead of losing history.
          const { logger } = await import(
            "@elizaos/cloud-shared/lib/utils/logger"
          );
          logger.warn("[SharedRuntimeConversation] history hydration failed", {
            agentId,
            channelId,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          this.hydration = undefined;
        });
      this.state.waitUntil(this.hydration);
    }
    // Join the in-flight hydration for a bounded time instead of failing the
    // turn at once (#22552). Hydration errors are logged above and leave
    // `conversation` unset, so they still surface as the retryable warming.
    const hydration = this.hydration;
    if (
      hydration &&
      (await hydrationSettledWithin(hydration, SHARED_TURN_HYDRATION_WAIT_MS))
    ) {
      // Re-read through a call: the hydration assigned the field meanwhile.
      const hydrated = this.hydratedConversation();
      if (hydrated) return hydrated;
    }
    throw new ConversationCacheWarmingError();
  }

  private hydratedConversation(): StoredConversation | null | undefined {
    return this.conversation;
  }

  /**
   * Join cold history hydration and load the modules used at turn ingress.
   * This is deliberately read-only: voice startup can pay the exact room's
   * initialization cost under its fixed greeting without landing a fake turn.
   */
  private async prewarmConversation(
    agentId: string,
    channelId: string,
    startEmpty: boolean,
  ): Promise<void> {
    if (this.prewarmReady) return;
    const startedAt = Date.now();
    try {
      await this.loadConversation(agentId, channelId, startEmpty);
    } catch (error) {
      if (!(error instanceof ConversationCacheWarmingError)) throw error;
      const hydration = this.hydration;
      if (hydration) await hydration;
    }
    if (!this.conversation) {
      throw new Error("Conversation prewarm failed to hydrate history.");
    }
    const historyReadyAt = Date.now();
    await this.runWithBindings(async () => {
      const imports: Promise<unknown>[] = [
        import(
          "@elizaos/cloud-shared/lib/services/shared-runtime/shared-runtime-chat"
        ),
        import(
          "@elizaos/cloud-shared/lib/services/shared-runtime/cached-agent-dates"
        ),
      ];
      imports.push(
        import(
          "@elizaos/cloud-shared/lib/services/shared-runtime/shared-eliza-runtime"
        ).then(({ prewarmSharedElizaStreamingContext }) =>
          prewarmSharedElizaStreamingContext(),
        ),
      );
      await Promise.all(imports);
    });
    this.prewarmReady = true;
    const completedAt = Date.now();
    this.state.waitUntil(
      import("@elizaos/cloud-shared/lib/utils/logger").then(({ logger }) => {
        logger.info(
          "[SharedRuntimeConversation] conversation prewarm completed",
          {
            agentId,
            channelId,
            historyMs: historyReadyAt - startedAt,
            runtimeMs: completedAt - historyReadyAt,
            totalMs: completedAt - startedAt,
          },
        );
      }),
    );
  }

  /**
   * Starts one room warmup without holding the serialized turn queue.
   *
   * The response body remains pending until the warmup finishes, so callers
   * still observe truthful completion. Response headers are returned
   * immediately and the Durable Object queue is released before that body is
   * consumed; otherwise a cold runtime build can head-of-line block the first
   * live voice turn behind the caller's coordinator header deadline.
   */
  private deferredPrewarmResponse(
    agentId: string,
    channelId: string,
    startEmpty: boolean,
  ): Response {
    if (!this.prewarmReady && !this.prewarm) {
      const prewarm = this.prewarmConversation(agentId, channelId, startEmpty);
      this.prewarm = prewarm;
      const clearPrewarm = () => {
        if (this.prewarm === prewarm) this.prewarm = undefined;
      };
      void prewarm.then(clearPrewarm, clearPrewarm);
      this.state.waitUntil(prewarm);
    }

    const completion = (this.prewarm ?? Promise.resolve()).then(() =>
      this.personalOwner(),
    );
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"success":'));
        void completion.then(
          (owner) => {
            if (canceled) return;
            // Keep-warm uses the verified owner to warm this identity's
            // organization-scoped rate-limit gate.
            controller.enqueue(
              new TextEncoder().encode(
                owner
                  ? `true,"organizationId":${JSON.stringify(owner.organizationId)}}`
                  : "true}",
              ),
            );
            controller.close();
          },
          (error) => {
            if (!canceled) controller.error(error);
          },
        );
      },
      cancel() {
        canceled = true;
      },
    });
    return new Response(body, {
      headers: {
        "Content-Type": "application/json",
        [RELEASE_QUEUE_BEFORE_BODY_HEADER]: "before-body",
      },
    });
  }

  /**
   * Recompute the persisted deadline set and (re)arm the single DO alarm to
   * the earliest remaining deadline, or cancel it when none remain. All alarm
   * scheduling funnels through here so the two lifecycles cannot clobber each
   * other's wake-ups.
   */
  private async updateAlarmDeadlines(
    mutate: (current: StoredAlarmDeadlines) => StoredAlarmDeadlines,
  ): Promise<void> {
    await this.runAlarmMutation(async () => {
      // A deadline update that was queued before deletion must not recreate an
      // alarm or storage after the tombstone lands.
      const deleted = await this.deletionTombstone();
      const current =
        (await this.state.storage.get<StoredAlarmDeadlines>(
          ALARM_DEADLINES_KEY,
        )) ?? {};
      const proposed = mutate(current);
      const next = deleted
        ? { ownerCaptureCleanupAt: proposed.ownerCaptureCleanupAt }
        : proposed;
      await this.writeAlarmDeadlines(this.state.storage, next);
    });
  }

  private async writeAlarmDeadlines(
    storage: Pick<
      DurableObjectTransaction,
      "delete" | "deleteAlarm" | "put" | "setAlarm"
    >,
    deadlines: StoredAlarmDeadlines,
  ): Promise<void> {
    const times = [
      deadlines.mirrorRetryAt,
      deadlines.idleExpiryAt,
      deadlines.ownerCaptureCleanupAt,
      deadlines.networkDeliveryRetryAt,
      deadlines.networkDeliveryAckRetryAt,
    ].filter((time): time is number => typeof time === "number");
    if (times.length === 0) {
      await storage.delete(ALARM_DEADLINES_KEY);
      await storage.deleteAlarm();
      return;
    }
    await storage.put(ALARM_DEADLINES_KEY, deadlines);
    await storage.setAlarm(Math.min(...times));
  }

  private async runAlarmMutation(
    operation: () => Promise<void>,
  ): Promise<void> {
    const current = this.alarmMutationQueue
      .catch(() => undefined)
      .then(operation);
    this.alarmMutationQueue = current;
    await current;
  }

  private async personalOwner(): Promise<StoredPersonalOwner | null> {
    if (this.personalOwnerRecord === undefined) {
      this.personalOwnerRecord =
        (await this.state.storage.get<StoredPersonalOwner>(
          PERSONAL_OWNER_KEY,
        )) ?? null;
    }
    return this.personalOwnerRecord;
  }

  /** Record the account behind a canonical personal identity once per change. */
  private async rememberPersonalOwner(
    agent: Pick<
      SharedRuntimeAgent,
      "id" | "organization_id" | "user_id" | "execution_tier"
    >,
  ): Promise<void> {
    if (!isCanonicalPersonalSharedAgent(agent)) return;
    const current = await this.personalOwner();
    if (
      current?.organizationId === agent.organization_id &&
      current.userId === agent.user_id
    ) {
      return;
    }
    const owner: StoredPersonalOwner = {
      organizationId: agent.organization_id,
      userId: agent.user_id,
    };
    await this.state.storage.put(PERSONAL_OWNER_KEY, owner);
    this.personalOwnerRecord = owner;
  }

  private async deletionTombstone(): Promise<StoredDeletionTombstone | null> {
    return (
      (await this.state.storage.get<StoredDeletionTombstone>(
        DELETION_TOMBSTONE_KEY,
      )) ?? null
    );
  }

  private async mobilePushTokens(): Promise<MobilePushTokenRecord[]> {
    const stored =
      (await this.state.storage.get<MobilePushTokenRecord[]>(
        MOBILE_PUSH_TOKENS_KEY,
      )) ?? [];
    return stored.filter(
      (record) =>
        typeof record?.token === "string" &&
        (record.platform === "ios" || record.platform === "android") &&
        typeof record.createdAt === "number",
    );
  }

  private async registerMobilePushToken(
    platform: MobilePushPlatform,
    token: string,
  ): Promise<void> {
    const current = await this.mobilePushTokens();
    const next = current.filter((record) => record.token !== token);
    next.push({ platform, token, createdAt: Date.now() });
    await this.state.storage.put(
      MOBILE_PUSH_TOKENS_KEY,
      next.slice(-MAX_MOBILE_PUSH_TOKENS),
    );
  }

  private async unregisterMobilePushToken(token: string): Promise<boolean> {
    const current = await this.mobilePushTokens();
    const next = current.filter((record) => record.token !== token);
    if (next.length === current.length) return false;
    if (next.length > 0)
      await this.state.storage.put(MOBILE_PUSH_TOKENS_KEY, next);
    else await this.state.storage.delete(MOBILE_PUSH_TOKENS_KEY);
    return true;
  }

  private async unregisterMobilePushTokens(
    tokens: ReadonlySet<string>,
  ): Promise<void> {
    if (tokens.size === 0) return;
    const current = await this.mobilePushTokens();
    const next = current.filter((record) => !tokens.has(record.token));
    if (next.length === current.length) return;
    if (next.length > 0)
      await this.state.storage.put(MOBILE_PUSH_TOKENS_KEY, next);
    else await this.state.storage.delete(MOBILE_PUSH_TOKENS_KEY);
  }

  private async mobilePushDeliveryLedger(): Promise<
    Record<string, MobilePushDeliveryLedgerEntry>
  > {
    return (
      (await this.state.storage.get<
        Record<string, MobilePushDeliveryLedgerEntry>
      >(MOBILE_PUSH_DELIVERY_LEDGER_KEY)) ?? {}
    );
  }

  private async saveMobilePushDeliveryLedger(
    ledger: Record<string, MobilePushDeliveryLedgerEntry>,
  ): Promise<void> {
    const bounded = Object.fromEntries(
      Object.entries(ledger)
        .sort(([leftKey, left], [rightKey, right]) => {
          const r =
            typeof right.updatedAt === "number" &&
            Number.isFinite(right.updatedAt)
              ? right.updatedAt
              : 0;
          const l =
            typeof left.updatedAt === "number" &&
            Number.isFinite(left.updatedAt)
              ? left.updatedAt
              : 0;
          return r - l || leftKey.localeCompare(rightKey);
        })
        .slice(0, MAX_MOBILE_PUSH_DELIVERY_LEDGER_ENTRIES),
    );
    await this.state.storage.put(MOBILE_PUSH_DELIVERY_LEDGER_KEY, bounded);
  }

  private async mutateMobilePushDeliveryLedger<T>(
    operation: (
      ledger: Record<string, MobilePushDeliveryLedgerEntry>,
    ) => Promise<T> | T,
  ): Promise<T> {
    let release = () => {};
    const previous = this.mobilePushLedgerQueue;
    this.mobilePushLedgerQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const ledger = await this.mobilePushDeliveryLedger();
      const result = await operation(ledger);
      await this.saveMobilePushDeliveryLedger(ledger);
      return result;
    } finally {
      release();
    }
  }

  private async performMobilePushDispatch(
    message: MobilePushMessage,
  ): Promise<void> {
    const config = resolveCloudApnsConfig(this.env);
    if (!config) return;
    this.apnsProvider ??= new CloudApnsProvider(config);
    const provider = this.apnsProvider;
    let records = (await this.mobilePushTokens()).filter(
      (record) => record.platform === "ios",
    );
    let ledgerId: string | undefined;
    let acceptedTokenIds = new Set<string>();
    const recordTokenIds = await Promise.all(
      records.map((record) => mobilePushLedgerDigest(record.token)),
    );
    const currentTokenIds = new Set(recordTokenIds);
    if (message.collapseKey) {
      ledgerId = await mobilePushLedgerDigest(message.collapseKey);
      const claim = await this.mutateMobilePushDeliveryLedger((ledger) => {
        const existing = ledger[ledgerId!];
        const now = Date.now();
        const suppress =
          existing?.status === "accepted" ||
          (existing?.status === "pending" &&
            now - existing.updatedAt < MOBILE_PUSH_PENDING_RETRY_MS);
        if (suppress) return { suppress: true, acceptedTokenIds: [] };
        const previouslyAccepted = [
          ...new Set(
            (existing?.acceptedTokens ?? []).filter((tokenId) =>
              currentTokenIds.has(tokenId),
            ),
          ),
        ].slice(-MAX_MOBILE_PUSH_TOKENS);
        ledger[ledgerId!] = {
          status: "pending",
          acceptedTokens: previouslyAccepted,
          updatedAt: now,
        };
        return { suppress: false, acceptedTokenIds: previouslyAccepted };
      });
      if (claim.suppress) return;
      acceptedTokenIds = new Set(claim.acceptedTokenIds);
      records = records.filter(
        (_record, index) => !acceptedTokenIds.has(recordTokenIds[index]),
      );
    }
    const attempts = await Promise.allSettled(
      records.map((record) => provider.send(record.token, message)),
    );
    const staleTokens = new Set<string>();
    const settledTokenIds = new Set(acceptedTokenIds);
    let transportFailures = 0;
    let providerRejections = 0;
    for (const [index, attempt] of attempts.entries()) {
      if (attempt.status === "rejected") {
        transportFailures++;
        continue;
      }
      const result = attempt.value;
      if (result.outcome === "unregistered") {
        staleTokens.add(records[index].token);
        settledTokenIds.add(await mobilePushLedgerDigest(records[index].token));
      } else if (result.outcome === "accepted") {
        settledTokenIds.add(await mobilePushLedgerDigest(records[index].token));
      } else if (result.outcome === "rejected") {
        providerRejections++;
      }
    }
    await this.unregisterMobilePushTokens(staleTokens);
    if (ledgerId) {
      const registeredTokenIds = new Set(
        await Promise.all(
          (await this.mobilePushTokens())
            .filter((record) => record.platform === "ios")
            .map((record) => mobilePushLedgerDigest(record.token)),
        ),
      );
      await this.mutateMobilePushDeliveryLedger((ledger) => {
        const currentAccepted = ledger[ledgerId!]?.acceptedTokens ?? [];
        ledger[ledgerId!] = {
          status:
            transportFailures + providerRejections === 0
              ? "accepted"
              : "retryable",
          acceptedTokens: [...new Set([...currentAccepted, ...settledTokenIds])]
            .filter((tokenId) => registeredTokenIds.has(tokenId))
            .slice(-MAX_MOBILE_PUSH_TOKENS),
          updatedAt: Date.now(),
        };
      });
    }
    if (transportFailures + providerRejections > 0) {
      throw new Error(
        `[SharedRuntimeConversation] APNs delivery failed (${transportFailures} transport, ${providerRejections} provider rejection)`,
      );
    }
  }

  private async dispatchMobilePush(message: MobilePushMessage): Promise<void> {
    if (!message.collapseKey)
      return await this.performMobilePushDispatch(message);
    const active = this.activeMobilePushDispatches.get(message.collapseKey);
    if (active) return await active;
    const dispatch = this.performMobilePushDispatch(message).finally(() => {
      if (
        this.activeMobilePushDispatches.get(message.collapseKey!) === dispatch
      ) {
        this.activeMobilePushDispatches.delete(message.collapseKey!);
      }
    });
    this.activeMobilePushDispatches.set(message.collapseKey, dispatch);
    return await dispatch;
  }

  private enqueueMobilePush(message: MobilePushMessage): void {
    this.state.waitUntil(
      this.dispatchMobilePush(message).catch(async (error: unknown) => {
        // error-policy:J7 APNs fan-out is observed after the owning response;
        // it must not hold the conversation's serialization lock.
        const { logger } = await import(
          "@elizaos/cloud-shared/lib/utils/logger"
        );
        logger.warn("[SharedRuntimeConversation] mobile push dispatch failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }),
    );
  }

  private async mirrorConversation(
    snapshot: StoredConversation,
  ): Promise<void> {
    // A mirror queued before the agent's deletion must not run after it: the
    // Postgres rows were purged with the agent, and a late merge would
    // resurrect deleted conversation content.
    if (await this.deletionTombstone()) return;
    try {
      const persisted =
        await this.state.storage.get<StoredConversation>(CONVERSATION_KEY);
      const completeHistory =
        persisted?.agentId === snapshot.agentId &&
        persisted.channelId === snapshot.channelId &&
        persisted.version === snapshot.version
          ? await this.loadCompleteHistory(persisted)
          : snapshot.history;
      await this.runWithBindings(async () => {
        const { sharedRuntimeHistoryRepository } = await import(
          "@elizaos/cloud-shared/db/repositories/shared-runtime-history"
        );
        await sharedRuntimeHistoryRepository.merge(
          snapshot.agentId,
          snapshot.channelId,
          completeHistory,
        );
        // The caller purges Postgres before dispatching the DO delete. A merge
        // already in flight can therefore finish after that purge. Re-check
        // the durable fence and remove the resurrected row before returning.
        if (await this.deletionTombstone()) {
          await sharedRuntimeHistoryRepository.deleteByAgent(snapshot.agentId);
        }
      });
      if (await this.deletionTombstone()) return;
      const current =
        await this.state.storage.get<StoredConversation>(CONVERSATION_KEY);
      if (
        current?.dirty &&
        current.agentId === snapshot.agentId &&
        current.channelId === snapshot.channelId &&
        current.version === snapshot.version
      ) {
        this.conversation = { ...current, dirty: false };
        await this.state.storage.put(CONVERSATION_KEY, this.conversation);
      }
      await this.updateAlarmDeadlines(
        ({ mirrorRetryAt: _settled, ...rest }) => rest,
      );
    } catch (error) {
      // error-policy:J7 the Durable Object copy is authoritative for active
      // chat; a failed reporting mirror is retried by alarm and must not kill
      // or delay the user-visible turn.
      const { logger } = await import("@elizaos/cloud-shared/lib/utils/logger");
      logger.warn("[SharedRuntimeConversation] Postgres mirror failed", {
        agentId: snapshot.agentId,
        channelId: snapshot.channelId,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.updateAlarmDeadlines((deadlines) => ({
        ...deadlines,
        mirrorRetryAt: Date.now() + RETRY_DELAY_MS,
      }));
    }
  }

  private scheduleMirror(snapshot: StoredConversation): Promise<void> {
    this.mirrorQueue = this.mirrorQueue.then(() =>
      this.mirrorConversation(snapshot),
    );
    this.state.waitUntil(this.mirrorQueue);
    return this.mirrorQueue;
  }

  private async archiveMessage(message: SharedTurnMessage): Promise<void> {
    const key = archiveMessageKey(message);
    const encoded = new TextEncoder().encode(JSON.stringify(message));
    if (encoded.byteLength <= HISTORY_ARCHIVE_CHUNK_BYTES) {
      await this.state.storage.put(key, message);
      return;
    }
    const chunkCount = Math.ceil(
      encoded.byteLength / HISTORY_ARCHIVE_CHUNK_BYTES,
    );
    for (let index = 0; index < chunkCount; index += 1) {
      const start = index * HISTORY_ARCHIVE_CHUNK_BYTES;
      await this.state.storage.put(
        `${HISTORY_ARCHIVE_BODY_PREFIX}${key.slice(HISTORY_ARCHIVE_PREFIX.length)}:${index}`,
        encoded.slice(start, start + HISTORY_ARCHIVE_CHUNK_BYTES),
      );
    }
    await this.state.storage.put(key, {
      kind: "chunked-history-message",
      chunkCount,
    } satisfies ChunkedArchivedMessage);
  }

  private async checkpointPendingHistory(
    messages: SharedTurnMessage[],
  ): Promise<void> {
    await this.state.storage.transaction(async (txn) => {
      for (const message of messages) {
        const key = archiveMessageKey(message);
        const encoded = new TextEncoder().encode(JSON.stringify(message));
        if (encoded.byteLength <= HISTORY_ARCHIVE_CHUNK_BYTES) {
          await txn.put(key, message);
          continue;
        }
        const chunkCount = Math.ceil(
          encoded.byteLength / HISTORY_ARCHIVE_CHUNK_BYTES,
        );
        for (let index = 0; index < chunkCount; index += 1) {
          const start = index * HISTORY_ARCHIVE_CHUNK_BYTES;
          await txn.put(
            `${HISTORY_ARCHIVE_BODY_PREFIX}${key.slice(HISTORY_ARCHIVE_PREFIX.length)}:${index}`,
            encoded.slice(start, start + HISTORY_ARCHIVE_CHUNK_BYTES),
          );
        }
        await txn.put(key, {
          kind: "chunked-history-message",
          chunkCount,
        } satisfies ChunkedArchivedMessage);
      }
    });
  }

  private async loadArchivedHistory(): Promise<SharedTurnMessage[]> {
    const archived = await this.state.storage.list<
      SharedTurnMessage | ChunkedArchivedMessage
    >({
      prefix: HISTORY_ARCHIVE_PREFIX,
    });
    const messages: SharedTurnMessage[] = [];
    for (const [key, value] of archived) {
      if (!isChunkedArchivedMessage(value)) {
        messages.push(value);
        continue;
      }
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      for (let index = 0; index < value.chunkCount; index += 1) {
        const chunk = await this.state.storage.get<Uint8Array>(
          `${HISTORY_ARCHIVE_BODY_PREFIX}${key.slice(HISTORY_ARCHIVE_PREFIX.length)}:${index}`,
        );
        if (!chunk) {
          throw new Error(
            `[SharedRuntimeConversation] archived history chunk ${index + 1}/${value.chunkCount} is missing for ${key}`,
          );
        }
        chunks.push(chunk);
        totalBytes += chunk.byteLength;
      }
      const encoded = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        encoded.set(chunk, offset);
        offset += chunk.byteLength;
      }
      messages.push(
        JSON.parse(new TextDecoder().decode(encoded)) as SharedTurnMessage,
      );
    }
    return messages;
  }

  private async loadCompleteHistory(
    current: StoredConversation,
  ): Promise<SharedTurnMessage[]> {
    const archived = await this.loadArchivedHistory();
    return mergeSharedRuntimeHistoryMessages(
      mergeSharedRuntimeHistoryMessages(archived, current.recall ?? []),
      current.history,
    );
  }

  private historyStore(startEmpty: boolean): SharedRuntimeHistoryStore {
    const pendingKey = (agentId: string, channelId: string) =>
      `${agentId}\u0000${channelId}`;
    return {
      load: async (agentId, channelId, _queryText) => {
        const current = await this.loadConversation(
          agentId,
          channelId,
          startEmpty,
        );
        return mergeSharedRuntimeHistoryMessages(
          await this.loadCompleteHistory(current),
          this.pendingHistory.get(pendingKey(agentId, channelId)) ?? [],
        );
      },
      stagePending: (agentId, channelId, messages) => {
        const key = pendingKey(agentId, channelId);
        this.pendingHistory.set(
          key,
          mergeSharedRuntimeHistoryMessages(
            this.pendingHistory.get(key) ?? [],
            messages,
          ),
        );
        this.pendingHistoryCheckpoint = this.pendingHistoryCheckpoint.then(
          async () => {
            await this.checkpointPendingHistory(messages);
          },
        );
      },
      checkpointPending: () => this.pendingHistoryCheckpoint,
      merge: async (agentId, channelId, messages) => {
        const key = pendingKey(agentId, channelId);
        const pending = this.pendingHistory.get(key) ?? [];
        const current = await this.loadConversation(
          agentId,
          channelId,
          startEmpty,
        );
        const merged = mergeSharedRuntimeHistoryMessages(
          mergeSharedRuntimeHistoryMessages(
            await this.loadCompleteHistory(current),
            pending,
          ),
          messages,
        );
        const retained = boundSnapshotHistory(
          merged.slice(-MAX_SNAPSHOT_MESSAGES),
        );
        const retainedKeys = new Set(retained.map(archiveMessageKey));
        for (const message of merged) {
          if (!retainedKeys.has(archiveMessageKey(message))) {
            await this.archiveMessage(message);
          }
        }
        const snapshot: StoredConversation = {
          agentId,
          channelId,
          history: retained,
          dirty: true,
          version: (this.conversation?.version ?? 0) + 1,
        };
        // Durable write FIRST: cancellation finalizers must be retryable. A
        // failed put leaves the prior in-memory state untouched so the same
        // response-body cancel/finalize path can attempt the write again.
        await this.state.storage.put(CONVERSATION_KEY, snapshot);
        this.conversation = snapshot;
        if (pending.length > 0) {
          const persistedKeys = new Set(pending.map(archiveMessageKey));
          const remaining = (this.pendingHistory.get(key) ?? []).filter(
            (message) => !persistedKeys.has(archiveMessageKey(message)),
          );
          if (remaining.length > 0) this.pendingHistory.set(key, remaining);
          else this.pendingHistory.delete(key);
        }
        this.scheduleMirror({ ...snapshot, history: merged });
        // Refresh the idle-expiry deadline on every save. Personal rooms are
        // exempt: their archive keys have no Postgres copy, so expiry could
        // not re-hydrate them.
        if (!startEmpty && !agentId.startsWith("personal:")) {
          await this.updateAlarmDeadlines((deadlines) => ({
            ...deadlines,
            idleExpiryAt: Date.now() + IDLE_EXPIRY_MS,
          }));
        }
        return snapshot.history;
      },
    };
  }

  private turnClaims(): SharedTurnClaimStore {
    return {
      claim: async (key, payloadHash) => {
        const claims =
          (await this.state.storage.get<StoredTurnClaim[]>(TURN_CLAIMS_KEY)) ??
          [];
        const existing = claims.find((claim) => claim.key === key);
        if (existing) {
          if (existing.hash !== payloadHash) return { state: "conflict" };
          if (existing.result) {
            return { state: "replay", result: existing.result };
          }
          // Pending claim with a matching payload: the prior execution failed
          // before landing (the room queue serializes turns, so nothing is in
          // flight) — re-execution under the same claim is the recovery path.
          return { state: "claimed" };
        }
        await this.state.storage.put(
          TURN_CLAIMS_KEY,
          boundTurnClaims([...claims, { key, hash: payloadHash }]),
        );
        return { state: "claimed" };
      },
      complete: async (key, result) => {
        const claims =
          (await this.state.storage.get<StoredTurnClaim[]>(TURN_CLAIMS_KEY)) ??
          [];
        await this.state.storage.put(
          TURN_CLAIMS_KEY,
          boundTurnClaims(
            claims.map((claim) =>
              claim.key === key ? { ...claim, result } : claim,
            ),
          ),
        );
      },
    };
  }

  private async activeCutoverSeal(): Promise<StoredCutoverSeal | null> {
    const seal =
      (await this.state.storage.get<StoredCutoverSeal>(CUTOVER_SEAL_KEY)) ??
      null;
    // A pending lease expires so a crashed migration cannot strand Shared.
    // A committed seal is the durable cutover authority: expiring it would let
    // a stale browser/native session resume the archived Shared transcript.
    if (!seal || seal.committed || seal.expiresAt > Date.now()) return seal;

    if (seal.fallback) {
      if (
        !seal.organizationId ||
        !seal.userId ||
        !seal.sourceAgentId ||
        !seal.dedicatedAgentId
      ) {
        return { ...seal, recoveryBlocked: true };
      }
      const scope = {
        organizationId: seal.organizationId,
        userId: seal.userId,
        sourceAgentId: seal.sourceAgentId,
        dedicatedAgentId: seal.dedicatedAgentId,
        fallback: seal.fallback,
      };
      const outcome = await this.runWithBindings(async () => {
        const { resolvePersonalFallbackCutoverRecovery } = await import(
          "@elizaos/cloud-shared/lib/services/personal-dedicated-fallback"
        );
        return await resolvePersonalFallbackCutoverRecovery(scope);
      });
      if (outcome === "released") {
        await this.state.storage.delete(CUTOVER_SEAL_KEY);
        return null;
      }
      if (outcome === "committed") {
        const recovered = {
          ...seal,
          committed: true,
          recoveryBlocked: undefined,
        };
        await this.state.storage.put(CUTOVER_SEAL_KEY, recovered);
        return recovered;
      }
      // Unlike the original upgrade marker, recovery_pending still owns this
      // journal. Time alone cannot invalidate an in-flight import's snapshot.
      return outcome === "pending" ? seal : { ...seal, recoveryBlocked: true };
    }

    // The DB marker commits before the final DO transition. If the Worker
    // crashes or loses the acknowledgement between those two durable writes,
    // an expired lease must recover the server-owned marker rather than
    // reopening Shared and splitting later turns into the archived log.
    if (seal.organizationId && seal.sourceAgentId && seal.dedicatedAgentId) {
      const organizationId = seal.organizationId;
      const sourceAgentId = seal.sourceAgentId;
      const recovery = await this.runWithBindings(async () => {
        const { resolvePersonalDedicatedCutoverRecovery } = await import(
          "@elizaos/cloud-shared/lib/services/agent-tier-upgrade-target"
        );
        return await resolvePersonalDedicatedCutoverRecovery({
          organizationId,
          ...(seal.userId ? { userId: seal.userId } : {}),
          sourceAgentId,
          dedicatedAgentId: seal.dedicatedAgentId!,
        });
      });
      if (recovery.state === "committed") {
        const recovered = {
          ...seal,
          userId: recovery.userId,
          committed: true,
          recoveryBlocked: undefined,
        };
        await this.state.storage.put(CUTOVER_SEAL_KEY, recovered);
        return recovered;
      }
      if (recovery.state === "conflict") {
        const blocked = { ...seal, recoveryBlocked: true as const };
        await this.state.storage.put(CUTOVER_SEAL_KEY, blocked);
        return blocked;
      }
    }
    await this.state.storage.delete(CUTOVER_SEAL_KEY);
    return null;
  }

  private async activeProvisionalConvergenceSeal(): Promise<StoredProvisionalConvergenceSeal | null> {
    const seal =
      (await this.state.storage.get<StoredProvisionalConvergenceSeal>(
        PROVISIONAL_CONVERGENCE_SEAL_KEY,
      )) ?? null;
    if (!seal || seal.expiresAt > Date.now()) return seal;
    await this.state.storage.delete(PROVISIONAL_CONVERGENCE_SEAL_KEY);
    return null;
  }

  private async activeProvisionalConvergenceReservation(): Promise<StoredProvisionalConvergenceReservation | null> {
    const reservation =
      (await this.state.storage.get<StoredProvisionalConvergenceReservation>(
        PROVISIONAL_CONVERGENCE_RESERVATION_KEY,
      )) ?? null;
    if (!reservation || reservation.expiresAt > Date.now()) return reservation;
    await this.state.storage.delete(PROVISIONAL_CONVERGENCE_RESERVATION_KEY);
    return null;
  }

  private async forwardToConvergedPersonalEliza(
    payload: ConversationRequest,
    alias: StoredProvisionalConvergenceAlias,
    signal: AbortSignal,
  ): Promise<Response> {
    const namespace = this.env.SHARED_RUNTIME_CONVERSATIONS;
    if (!namespace) {
      throw new Error(
        "Shared runtime namespace is unavailable for personal history alias",
      );
    }

    let forwarded: ConversationRequest = payload;
    if (
      payload.operation === "personal-bridge" ||
      payload.operation === "personal-stream"
    ) {
      forwarded = {
        ...payload,
        agent: {
          ...payload.agent,
          id: alias.targetAgentId,
          user_id: alias.targetUserId,
          organization_id: alias.targetOrganizationId,
        },
        rpc: {
          ...payload.rpc,
          params: {
            ...payload.rpc.params,
            roomId: alias.targetAgentId,
          },
        },
      };
    } else if (
      payload.operation === "prewarm" ||
      payload.operation === "history" ||
      payload.operation === "lifecycle" ||
      payload.operation === "cutover-seal"
    ) {
      forwarded = {
        ...payload,
        agentId: alias.targetAgentId,
        roomId: alias.targetAgentId,
      };
    }

    return await namespace
      .getByName(`${alias.targetAgentId}:${alias.targetAgentId}`)
      .fetch("https://shared-runtime.internal/converged-personal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(forwarded),
        signal,
      });
  }

  private async readOwnerCapture(request: Request): Promise<Response> {
    const forbidden = () =>
      Response.json(
        { code: "owner_capture_read_forbidden" },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      );
    if (request.method !== "POST" || (await this.deletionTombstone()))
      return forbidden();
    const reader = request.body?.getReader();
    if (!reader) return forbidden();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > 4096) {
          await reader.cancel();
          return forbidden();
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    const raw = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
      raw.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return forbidden();
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      return forbidden();
    if (
      ![
        "readerUserId,sessionId",
        "captureId,readerUserId,sessionId",
        "readerUserId,sessionId,verifiedAdmin",
        "captureId,readerUserId,sessionId,verifiedAdmin",
      ].includes(Object.keys(body).sort().join(","))
    )
      return forbidden();
    const locator = body as {
      sessionId?: unknown;
      captureId?: unknown;
      readerUserId?: unknown;
      verifiedAdmin?: unknown;
    };
    const policy = parseOwnerCapturePolicy(
      this.env.SHARED_OWNER_MODEL_CAPTURE_POLICY,
    );
    if (
      !policy ||
      locator.sessionId !== policy.sessionId ||
      locator.readerUserId !== policy.readerUserId ||
      (locator.captureId !== undefined &&
        typeof locator.captureId !== "string") ||
      !this.env.BLOB
    )
      return forbidden();
    if (
      locator.verifiedAdmin !== undefined &&
      typeof locator.verifiedAdmin !== "boolean"
    )
      return forbidden();
    const authenticatedOwner = locator.readerUserId === policy.userId;
    const verifiedAdmin = !authenticatedOwner && locator.verifiedAdmin === true;
    if (!authenticatedOwner && !verifiedAdmin) return forbidden();
    const principal = {
      organizationId: policy.organizationId,
      userId: policy.readerUserId,
      authenticatedOwner,
      verifiedAdmin,
    };
    const context = await this.state.storage.get<{
      agentId: string;
      channelId: string;
      roomId: string;
      organizationId: string;
      userId: string;
      channelType: string;
    }>(`owner-capture-context:${policy.sessionId}`);
    const conversation =
      this.conversation ??
      (await this.state.storage.get<StoredConversation>(CONVERSATION_KEY));
    if (
      !context ||
      !conversation ||
      context.channelType !== ChannelType.DM ||
      context.organizationId !== policy.organizationId ||
      context.userId !== policy.userId ||
      context.roomId !== policy.roomId ||
      context.agentId !==
        personalSharedAgentId({
          organizationId: policy.organizationId,
          userId: policy.userId,
        }) ||
      conversation.agentId !== context.agentId ||
      conversation.channelId !== context.channelId ||
      sharedRuntimeConversationRoomId(context.channelId) !== policy.roomId
    )
      return forbidden();
    try {
      if (locator.captureId === undefined) {
        const result = await listOwnerCaptureReservations({
          storage: this.state.storage,
          sessionId: policy.sessionId,
          principal,
          roomId: policy.roomId,
        });
        return Response.json(result, {
          headers: { "Cache-Control": "no-store" },
        });
      }
      const result = await this.runWithBindings(() =>
        readEncryptedOwnerCapture({
          bucket: this.env.BLOB!,
          storage: this.state.storage,
          locator: {
            sessionId: policy.sessionId,
            captureId: locator.captureId as string,
          },
          principal,
          roomId: policy.roomId,
        }),
      );
      return Response.json(result, {
        headers: { "Cache-Control": "no-store" },
      });
    } catch {
      return forbidden();
    }
  }

  private async acknowledgeNetworkDelivery(
    key: string,
    intent: NetworkDeliveryIntent,
  ): Promise<void> {
    const handled = intent.delivery.handled;
    if (!handled || !intent.receipt) return;
    const pending =
      (await this.state.storage.get<string[]>(NETWORK_DELIVERY_ACK_KEY)) ?? [];
    await this.state.storage.put({
      [key]: { ...intent, serviceReceiptPending: true },
      [NETWORK_DELIVERY_ACK_KEY]: [...new Set([...pending, key])],
    });
    await this.updateAlarmDeadlines((current) => ({
      ...current,
      networkDeliveryAckRetryAt: Date.now() + RETRY_DELAY_MS,
    }));
    try {
      const client = new NetworkServiceClient({
        baseUrl: String(this.env.NETWORK_SERVICE_URL ?? ""),
        secret: String(this.env.SERVICE_TURN_SECRET ?? ""),
      });
      await client.turnReceipt({
        channel: intent.delivery.platform,
        messageId: handled.messageId,
        replyIds: handled.replyIds,
        outcome: "accepted",
        providerMessageIds: intent.receipt.providerMessageIds,
        historyRecorded: handled.replyIds.length > 0,
      });
      const remaining = (
        (await this.state.storage.get<string[]>(NETWORK_DELIVERY_ACK_KEY)) ?? []
      ).filter((value) => value !== key);
      await this.state.storage.put({
        [key]: { ...intent, serviceReceiptPending: false },
        [NETWORK_DELIVERY_ACK_KEY]: remaining,
      });
      if (remaining.length === 0)
        await this.updateAlarmDeadlines(
          ({ networkDeliveryAckRetryAt: _due, ...rest }) => rest,
        );
    } catch (error) {
      const { logger } = await import("@elizaos/cloud-shared/lib/utils/logger");
      logger.warn("[Network delivery] service acknowledgement pending", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      // Provider acceptance/history are already durable. Retry only this
      // idempotent service acknowledgement, never the send.
    }
  }

  private async networkDelivery(
    payload: Extract<ConversationRequest, { operation: "network-delivery" }>,
    alarmKey?: string,
  ): Promise<Response> {
    const d = payload.delivery;
    const approvedPhotos =
      d?.approvedPhotos && parseApprovedRelayPhotos(d.approvedPhotos);
    const failure = (error: string, status = 422, retryable = false) =>
      Response.json(
        {
          ok: false,
          error:
            error === "unknown" || error === "opted_out" || error === "invalid"
              ? error
              : "rejected",
          ...(error === "unknown" ||
          error === "opted_out" ||
          error === "invalid"
            ? {}
            : { code: error }),
          retryable,
        },
        { status },
      );
    if (this.env.NETWORK_PERSONAL_CONTINUITY_ENABLED !== "true")
      return failure("network_personal_continuity_disabled", 503);
    if (
      (d?.project !== "network" && d?.project !== "eliza-app") ||
      (d.approvedPhotos !== undefined &&
        (!approvedPhotos ||
          d.platform !== "blooio" ||
          d.handled ||
          d.inbound ||
          d.compliance ||
          !d.app ||
          "networkAuthority" in d ||
          "networkParentTurn" in d ||
          "policyReply" in d ||
          approvedPhotos.some((p) => p.app !== d.app))) ||
      typeof d.text !== "string" ||
      (d.handled &&
        (typeof d.handled.messageId !== "string" ||
          !d.handled.messageId ||
          !Array.isArray(d.handled.replyIds) ||
          !d.handled.replyIds.every(
            (value) => typeof value === "string" && value.trim(),
          ) ||
          new Set(d.handled.replyIds).size !== d.handled.replyIds.length ||
          !d.inbound ||
          d.inbound.id !==
            `${d.platform}:${d.project}:${d.handled.messageId}` ||
          (d.text.trim()
            ? d.handled.replyIds.length === 0
            : d.handled.replyIds.length !== 0))) ||
      (d.app !== undefined &&
        !["ntwrk", "slop", "peon", "friends"].includes(d.app)) ||
      typeof d.userId !== "string" ||
      !d.userId.trim() ||
      typeof d.organizationId !== "string" ||
      !d.organizationId.trim() ||
      (d.platform !== "blooio" && d.platform !== "twilio") ||
      typeof d.phoneNumber !== "string" ||
      !/^\+[1-9]\d{6,14}$/.test(d.phoneNumber) ||
      typeof d.idempotencyKey !== "string" ||
      !d.idempotencyKey.trim() ||
      d.idempotencyKey.length > 200 ||
      d.text.length > 1600 ||
      (!d.text.trim() && !d.inbound) ||
      payload.agentId !== personalSharedAgentId(d) ||
      payload.roomId !== payload.agentId ||
      (d.inbound &&
        (typeof d.inbound.id !== "string" ||
          !d.inbound.id.trim() ||
          typeof d.inbound.text !== "string" ||
          !d.inbound.text.trim() ||
          !Number.isSafeInteger(d.inbound.createdAt) ||
          d.inbound.createdAt <= 0)) ||
      (d.compliance &&
        (!d.inbound ||
          !["stop", "help", "start"].includes(d.compliance.command) ||
          d.compliance.messageId !== d.inbound.id ||
          d.inbound.text.trim().toLowerCase() !== d.compliance.command))
    )
      return failure("invalid", 400);
    const namespace = this.env.SHARED_RUNTIME_CONVERSATIONS as
      | DurableObjectNamespace
      | undefined;
    if (
      !namespace ||
      !this.state.id.equals(
        namespace.idFromName(`${payload.agentId}:${payload.agentId}`),
      )
    )
      return failure("invalid_room", 400);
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
    const key = NETWORK_DELIVERY_PREFIX + (await digest(d.idempotencyKey));
    const hash = await digest(
      JSON.stringify([
        payload.agentId,
        d.project,
        d.app ?? null,
        d.userId,
        d.organizationId,
        d.phoneNumber,
        d.platform,
        d.idempotencyKey,
        d.text,
        d.inbound ? [d.inbound.id, d.inbound.text] : null,
        d.handled ? [d.handled.messageId, d.handled.replyIds] : null,
        d.compliance ? [d.compliance.command, d.compliance.messageId] : null,
        ...(d.project === "eliza-app"
          ? [d.connectorAccountId, d.inbound?.transport ?? null]
          : []),
        ...(approvedPhotos ? [["approved-photos", approvedPhotos]] : []),
      ]),
    );
    let intent = await this.state.storage.get<NetworkDeliveryIntent>(key);
    let networkReplyTo: string | undefined;
    if (alarmKey !== undefined) {
      // This argument comes only from the room's private alarm queue. A caller
      // cannot choose it in the request. Never grant initial dispatch here.
      if (
        payload.reconcileOnly &&
        alarmKey === key &&
        intent &&
        intent.hash === hash &&
        JSON.stringify(d) === JSON.stringify(intent.delivery) &&
        (intent.state === "rejected" ||
          (intent.state === "prepared" &&
            intent.dispatchedAt === undefined &&
            !intent.receipt &&
            !intent.serviceReceiptPending &&
            !("serviceReceiptExhaustedAt" in intent)))
      ) {
        // Release the active lock for a never-dispatched ("prepared") or
        // already-rejected intent so a mid-prepare eviction cannot wedge the
        // room forever while keeping alarm recovery strictly non-dispatching.
        if (
          (await this.state.storage.get<string>(
            NETWORK_DELIVERY_ACTIVE_KEY,
          )) === key
        ) {
          await this.state.storage.delete(NETWORK_DELIVERY_ACTIVE_KEY);
          await this.updateAlarmDeadlines(
            ({ networkDeliveryRetryAt: _due, ...rest }) => rest,
          );
        }
        return failure("invalid_recovery", 403);
      }
      if (
        !payload.reconcileOnly ||
        alarmKey !== key ||
        !intent ||
        intent.hash !== hash ||
        intent.state === "prepared" ||
        intent.state === "rejected" ||
        JSON.stringify(d) !== JSON.stringify(intent.delivery)
      )
        return failure("invalid_recovery", 403);
      const outstanding =
        intent.state === "complete"
          ? intent.serviceReceiptPending &&
            (
              await this.state.storage.get<string[]>(NETWORK_DELIVERY_ACK_KEY)
            )?.includes(key)
          : (await this.state.storage.get<string>(
              NETWORK_DELIVERY_ACTIVE_KEY,
            )) === key;
      const owner = parseNetworkAdmissionPolicy(
        this.env.NETWORK_OWNED_INGRESS_POLICY,
      );
      if (
        !outstanding ||
        !owner ||
        owner.project !== d.project ||
        owner.platform !== d.platform ||
        owner.connectorAccountId !== d.connectorAccountId ||
        !networkPolicyAllowsPhone(owner, d.phoneNumber) ||
        !networkAccountMatchesPolicy(
          {
            userId: d.userId,
            organizationId: d.organizationId,
            agentId: payload.agentId,
            roomId: payload.roomId,
          },
          owner,
        )
      )
        return failure("invalid_recovery", 403);
    } else if (d.project === "eliza-app" && d.handled) {
      const verified = payload.trustedNetworkAdmission
        ? await verifyNetworkHandledEnvelope(
            payload.trustedNetworkAdmission,
            this.env,
          )
        : undefined;
      const policy = parseNetworkAdmissionPolicy(
        this.env.NETWORK_OWNED_INGRESS_POLICY,
      );
      if (
        !verified ||
        !policy ||
        !verified.handled.response.accountEligible ||
        !networkAccountMatchesPolicy(
          {
            userId: d.userId,
            organizationId: d.organizationId,
            agentId: payload.agentId,
            roomId: payload.roomId,
          },
          policy,
        )
      )
        return failure("invalid_admission", 403);
      const { ingress, handled } = verified;
      if (
        d.platform !== ingress.platform ||
        d.project !== ingress.project ||
        d.connectorAccountId !== ingress.connectorAccountId ||
        d.phoneNumber !== ingress.phoneNumber ||
        d.inbound?.id !== ingress.messageId ||
        d.inbound?.text !== ingress.message ||
        d.inbound?.createdAt !== handled.request.receivedAt ||
        d.inbound?.transport !== handled.request.transport ||
        d.handled?.messageId !== handled.request.messageId ||
        JSON.stringify(d.handled.replyIds) !==
          JSON.stringify(handled.response.replyIds) ||
        d.text !== handled.response.replies.join("\n\n") ||
        d.app !== (handled.response.app ?? undefined) ||
        d.idempotencyKey !==
          `network:handled:${d.platform}:${handled.request.messageId}`
      )
        return failure("invalid_admission", 403);
      const command = ingress.message.trim().toLowerCase();
      if (
        d.platform === "blooio" &&
        handled.request.to === ingress.connectorAccountId &&
        handled.request.transport === "imessage" &&
        handled.response.replyKind === "reply" &&
        handled.response.replyIds.length > 0 &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(handled.request.messageId) &&
        (isImessageQuestion(handled.request.text) ||
          handled.response.reason === "profile_read")
      )
        networkReplyTo = handled.request.messageId;
      if (
        d.compliance &&
        (handled.response.replyKind !== "compliance" ||
          d.compliance.command !== command ||
          d.compliance.messageId !== ingress.messageId)
      )
        return failure("invalid_admission", 403);
    }

    if (alarmKey === undefined && d.project === "eliza-app" && !d.handled) {
      const verified = payload.trustedNetworkServiceDelivery
        ? await verifyNetworkServiceDeliveryEnvelope(
            payload.trustedNetworkServiceDelivery,
            this.env,
          )
        : undefined;
      if (
        !verified ||
        !networkAccountMatchesPolicy(
          {
            userId: d.userId,
            organizationId: d.organizationId,
            agentId: payload.agentId,
            roomId: payload.roomId,
          },
          verified.policy,
        )
      )
        return failure("invalid_admission", 403);
      const original = verified.delivery,
        p = verified.policy;
      if (
        d.project !== p.project ||
        d.connectorAccountId !== p.connectorAccountId ||
        d.phoneNumber !== original.to ||
        d.platform !== (original.channel ?? "blooio") ||
        d.app !== original.app ||
        d.text !== original.text ||
        JSON.stringify(approvedPhotos) !==
          JSON.stringify(original.approvedPhotos) ||
        d.idempotencyKey !== `network:svc:${original.id}` ||
        d.inbound ||
        d.compliance
      )
        return failure("invalid_admission", 403);
      if (
        payload.trustedNetworkServiceDelivery!.path.endsWith("/receipt") &&
        !payload.reconcileOnly
      )
        return failure("invalid_admission", 403);
    }
    if (intent && intent.hash !== hash)
      return failure("delivery_conflict", 409);
    if (approvedPhotos && this.env.NETWORK_RELAY_ENABLED !== "1") {
      if (!intent) return failure("photo_relay_disabled", 403);
      if (intent.state === "prepared") {
        // Only the never-dispatched state can be finalized without a receipt.
        // Contradictory dispatch/acceptance markers must remain held, not retried.
        if (
          intent.dispatchedAt !== undefined ||
          intent.receipt ||
          intent.serviceReceiptPending ||
          "serviceReceiptExhaustedAt" in intent
        )
          return failure("unknown", 202);
        await this.state.storage.put(key, {
          ...intent,
          state: "rejected",
          refusal: { error: "rejected", retryable: false },
        });
        if (
          (await this.state.storage.get(NETWORK_DELIVERY_ACTIVE_KEY)) === key
        ) {
          await this.state.storage.delete(NETWORK_DELIVERY_ACTIVE_KEY);
          await this.updateAlarmDeadlines(
            ({ networkDeliveryRetryAt: _due, ...rest }) => rest,
          );
        }
        return failure("photo_relay_disabled", 403);
      }
      // Dispatching/unknown/accepted/complete intents keep their existing
      // receipt-only recovery; closing admission cannot discard an acceptance.
    }
    if (payload.reconcileOnly && (!intent || intent.state === "prepared"))
      return failure("unknown", 202);
    if (intent?.state === "complete" || intent?.state === "rejected") {
      if ((await this.state.storage.get(NETWORK_DELIVERY_ACTIVE_KEY)) === key) {
        await this.state.storage.delete(NETWORK_DELIVERY_ACTIVE_KEY);
        await this.updateAlarmDeadlines(
          ({ networkDeliveryRetryAt: _due, ...rest }) => rest,
        );
      }
      if (intent.state === "complete" && intent.receipt) {
        if (intent.serviceReceiptPending)
          await this.acknowledgeNetworkDelivery(key, intent);
        return Response.json({
          ok: true,
          replayed: true,
          providerMessageIds: intent.receipt.providerMessageIds,
          acceptedAt: intent.receipt.acceptedAt,
          history:
            !intent.delivery.handled ||
            intent.delivery.handled.replyIds.length > 0,
        });
      }
      return failure(
        intent.refusal?.error ?? "rejected",
        422,
        intent.refusal?.retryable ?? false,
      );
    }
    const active = await this.state.storage.get<string>(
      NETWORK_DELIVERY_ACTIVE_KEY,
    );
    if (active && active !== key) return failure("delivery_pending", 423, true);
    const base = String(this.env.ELIZA_APP_WEBHOOK_GATEWAY_URL ?? "").replace(
      /\/+$/,
      "",
    );
    const secret = this.env.GATEWAY_INTERNAL_SECRET;
    if (!base || typeof secret !== "string" || !secret)
      return failure("unavailable", 503, true);
    if (
      d.handled &&
      (typeof this.env.NETWORK_SERVICE_URL !== "string" ||
        !this.env.NETWORK_SERVICE_URL ||
        typeof this.env.SERVICE_TURN_SECRET !== "string" ||
        this.env.SERVICE_TURN_SECRET.length < 32)
    )
      return failure("service_receipt_unavailable", 503, true);
    const replayed = Boolean(intent);
    if (!intent || intent.state === "prepared") {
      if (await this.activeCutoverSeal())
        return failure("personal_eliza_dedicated", 409);
      if (
        (await this.activeProvisionalConvergenceSeal()) ||
        (await this.activeProvisionalConvergenceReservation())
      )
        return failure("personal_convergence_in_progress", 423, true);
      const allowed = await this.runWithBindings(async () => {
        const [{ usersRepository }, { findActivePersonalDedicatedTarget }] =
          await Promise.all([
            import("@elizaos/cloud-shared/db/repositories/users"),
            import(
              "@elizaos/cloud-shared/lib/services/agent-tier-upgrade-target"
            ),
          ]);
        const user = await usersRepository.findByPhoneNumberWithOrganization(
          d.phoneNumber,
        );
        if (
          !user ||
          user.id !== d.userId ||
          user.organization_id !== d.organizationId ||
          user.phone_number !== d.phoneNumber ||
          !user.phone_verified ||
          !user.is_active ||
          user.deleted_at ||
          !user.organization?.is_active
        )
          return false;
        return !(await findActivePersonalDedicatedTarget(
          d.organizationId,
          d.userId,
          payload.agentId,
        ));
      });
      if (!allowed) {
        if (intent) {
          await this.state.storage.put(key, {
            ...intent,
            state: "rejected",
            refusal: { error: "rejected", retryable: false },
          });
          await this.state.storage.delete(NETWORK_DELIVERY_ACTIVE_KEY);
        }
        return failure("account_unavailable", 409);
      }
      intent ??= {
        hash,
        providerKey: `network:personal:${payload.agentId.slice(9)}:${await digest(d.idempotencyKey)}`,
        state: "prepared",
        delivery: d,
        ...(networkReplyTo ? { networkReplyTo } : {}),
        ...(d.inbound ? { inbound: d.inbound } : {}),
      };
      // This durable fence survives eviction. Cutover/deletion cannot overtake
      // an unresolved send even after the in-memory room queue is lost.
      await this.state.storage.put({
        [key]: intent,
        [NETWORK_DELIVERY_ACTIVE_KEY]: key,
      });
    }
    // Reuse the room's existing multiplexed alarm for lossless receipt/history
    // recovery. Dispatching/unknown intents can only perform a read-only query.
    await this.updateAlarmDeadlines((current) => ({
      ...current,
      networkDeliveryRetryAt: Date.now() + RETRY_DELAY_MS,
    }));
    if (intent.state === "prepared" && intent.inbound)
      await this.historyStore(true).merge(
        payload.agentId,
        sharedRuntimeRoomKey(payload.agentId, payload.roomId),
        [
          {
            id: `network-inbound:${intent.inbound.id}`,
            role: "user",
            content: intent.inbound.text,
            createdAt: intent.inbound.createdAt,
            ...(intent.inbound.transport
              ? { channel: intent.inbound.transport }
              : {}),
          },
        ],
      );
    if (!d.text.trim()) {
      intent = {
        ...intent,
        state: "complete",
        receipt: {
          providerMessageIds: [],
          acceptedAt: new Date().toISOString(),
        },
      };
    } else if (!intent.receipt) {
      const recovering = intent.state !== "prepared";
      if (!recovering) {
        intent = { ...intent, state: "dispatching", dispatchedAt: Date.now() };
        await this.state.storage.put(key, intent);
      } else if (intent.dispatchedAt === undefined) {
        // An intent stored before dispatchedAt existed: its claim window
        // starts now, so a claim still in flight is not abandoned at once.
        intent = { ...intent, dispatchedAt: Date.now() };
        await this.state.storage.put(key, intent);
      }
      // A send the gateway never received (502, refused connection, early
      // timeout) leaves no claim, and a plain receipt read answers "unknown"
      // forever while this delivery holds the room. After the claim window,
      // ask the gateway to settle an unclaimed key as not sent.
      const abandonUnclaimed =
        recovering &&
        Date.now() - (intent.dispatchedAt ?? Date.now()) >=
          NETWORK_DELIVERY_UNCLAIMED_GRACE_MS;
      const gatewayBody = JSON.stringify({
        platform: d.platform,
        project: d.project,
        ...(d.connectorAccountId
          ? { connectorAccountId: d.connectorAccountId }
          : {}),
        ...(d.app ? { app: d.app } : {}),
        phoneNumber: d.phoneNumber,
        text: d.text,
        ...(approvedPhotos ? { approvedPhotos } : {}),
        idempotencyKey: intent.providerKey,
        ...(intent.networkReplyTo
          ? { networkReplyTo: intent.networkReplyTo }
          : {}),
        ...(d.compliance ? { networkCompliance: d.compliance } : {}),
        ...(abandonUnclaimed ? { abandonUnclaimed: true } : {}),
      });
      const path = recovering
        ? "/internal/deliver/receipt"
        : "/internal/deliver";
      let response: Response | undefined;
      let receipt: Record<string, unknown> | null = null;
      try {
        const signed =
          d.compliance || approvedPhotos || intent.networkReplyTo
            ? await svcSign(String(this.env.SERVICE_TURN_SECRET ?? ""), {
                method: "POST",
                path,
                id: intent.providerKey,
                body: gatewayBody,
              })
            : {};
        response = await fetch(`${base}${path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Secret": secret,
            ...signed,
          },
          body: gatewayBody,
          signal: AbortSignal.timeout(10000),
        });
        receipt = (await response.json()) as Record<string, unknown>;
      } catch {
        // Any failure after a durable dispatch intent is ambiguous. A retry is
        // read-only receipt recovery, never another provider send.
      }
      const accepted = acceptedNetworkGatewayReceipt(
        response?.status ?? 0,
        receipt,
        intent.providerKey,
      );
      if (accepted) {
        intent = {
          ...intent,
          state: "accepted",
          receipt: {
            acceptedAt: accepted.acceptedAt,
            providerMessageIds: accepted.providerMessageIds,
          },
        };
        await this.state.storage.put(key, intent);
      } else if (
        !recovering &&
        receipt?.success === false &&
        receipt.acceptance === "not_accepted" &&
        receipt.retryable === true
      ) {
        // The gateway sent nothing and released its claim (ledger or receipt
        // store down, send failed before the connector): the same key must
        // dispatch again on the caller's retry, not replay a final rejection.
        const { dispatchedAt: _dispatchedAt, ...prepared } = intent;
        intent = { ...prepared, state: "prepared" };
        await this.state.storage.put(key, intent);
        await this.state.storage.delete(NETWORK_DELIVERY_ACTIVE_KEY);
        await this.updateAlarmDeadlines(
          ({ networkDeliveryRetryAt: _due, ...rest }) => rest,
        );
        return failure("unavailable", 503, true);
      } else if (
        (!recovering ||
          (abandonUnclaimed && receipt?.code === "not_claimed")) &&
        receipt?.success === false &&
        receipt.acceptance === "not_accepted"
      ) {
        intent = {
          ...intent,
          state: "rejected",
          refusal: {
            error:
              receipt.code === "recipient_opted_out" ? "opted_out" : "rejected",
            retryable: false,
          },
        };
        await this.state.storage.put(key, intent);
        await this.state.storage.delete(NETWORK_DELIVERY_ACTIVE_KEY);
        return failure(intent.refusal?.error ?? "rejected", 422);
      } else {
        await this.state.storage.put(key, { ...intent, state: "unknown" });
        return failure("unknown", 202);
      }
    }
    if (intent.receipt && d.text.trim())
      await this.historyStore(true).merge(
        payload.agentId,
        sharedRuntimeRoomKey(payload.agentId, payload.roomId),
        [
          {
            id: `network-delivered:${intent.providerKey}`,
            role: "assistant",
            content: d.text,
            ...(approvedPhotos
              ? {
                  relayPhotoRefs: approvedPhotos.map(
                    ({ photoId, itemId, sha256, bytes, contentType }) => ({
                      photoId,
                      itemId,
                      sha256,
                      bytes,
                      contentType,
                    }),
                  ),
                }
              : {}),
            createdAt: Date.parse(intent.receipt.acceptedAt),
          },
        ],
      );
    intent = {
      ...intent,
      state: "complete",
      ...(d.handled ? { serviceReceiptPending: true } : {}),
    };
    const pendingAcknowledgements = d.handled
      ? ((await this.state.storage.get<string[]>(NETWORK_DELIVERY_ACK_KEY)) ??
        [])
      : [];
    await this.state.storage.put({
      [key]: intent,
      ...(d.handled
        ? {
            [NETWORK_DELIVERY_ACK_KEY]: [
              ...new Set([...pendingAcknowledgements, key]),
            ],
          }
        : {}),
    });
    if (d.handled)
      await this.updateAlarmDeadlines((current) => ({
        ...current,
        networkDeliveryAckRetryAt: Date.now() + RETRY_DELAY_MS,
      }));
    await this.state.storage.delete(NETWORK_DELIVERY_ACTIVE_KEY);
    await this.updateAlarmDeadlines(
      ({ networkDeliveryRetryAt: _due, ...rest }) => rest,
    );
    if (d.handled) await this.acknowledgeNetworkDelivery(key, intent);
    return Response.json({
      ok: true,
      replayed,
      providerMessageIds: intent.receipt?.providerMessageIds ?? [],
      acceptedAt: intent.receipt?.acceptedAt,
      history:
        !intent.delivery.handled || intent.delivery.handled.replyIds.length > 0,
    });
  }
  private async handle(request: Request, alarmKey?: string): Promise<Response> {
    if (new URL(request.url).pathname === "/owner-capture/read")
      return this.readOwnerCapture(request);
    let parsedPayload: ConversationRequest;
    try {
      parsedPayload = (await request.json()) as ConversationRequest;
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const payload = parsedPayload;
    if (
      (payload.operation === "personal-bridge" ||
        payload.operation === "personal-stream") &&
      personalSharedProjectScope(payload.agent.project) === "network" &&
      this.env.NETWORK_PERSONAL_CONTINUITY_ENABLED !== "true"
    ) {
      return Response.json(
        { success: false, code: "network_personal_continuity_disabled" },
        { status: 503 },
      );
    }
    if (
      payload.operation !== "network-delivery" &&
      payload.operation !== "history" &&
      (await this.state.storage.get(NETWORK_DELIVERY_ACTIVE_KEY))
    ) {
      return Response.json(
        { success: false, code: "network_delivery_pending", retryable: false },
        { status: 423 },
      );
    }
    const suppliedChannel = "channel" in payload ? payload.channel : undefined;
    const channel =
      suppliedChannel === undefined
        ? undefined
        : parseSharedRuntimeChannel(suppliedChannel);
    if (suppliedChannel !== undefined && channel === null) {
      return Response.json(
        {
          success: false,
          error: "Invalid Shared runtime channel",
          code: "invalid_channel",
        },
        { status: 400 },
      );
    }
    const validatedChannel = channel ?? undefined;
    const suppliedAccountState =
      "trustedAccountState" in payload
        ? payload.trustedAccountState
        : undefined;
    const accountState =
      suppliedAccountState === undefined
        ? undefined
        : parsePersonalSharedFallbackAccountState(suppliedAccountState);
    if (suppliedAccountState !== undefined && accountState === null) {
      return Response.json(
        {
          success: false,
          error: "Invalid personal fallback account state",
          code: "invalid_account_state",
        },
        { status: 400 },
      );
    }
    const validatedAccountState = accountState ?? undefined;
    const suppliedNetwork =
      "trustedNetworkContext" in payload
        ? payload.trustedNetworkContext
        : undefined;
    const networkContext =
      suppliedNetwork === undefined
        ? undefined
        : parseNetworkSharedTurnContext(suppliedNetwork);
    if (
      suppliedNetwork !== undefined &&
      (!networkContext ||
        !(
          payload.operation === "personal-bridge" ||
          payload.operation === "personal-stream"
        ) ||
        !networkSharedTurnMatches(
          payload.agent,
          payload.rpc.params?.roomId,
          networkContext,
        ) ||
        (validatedAccountState && "membership" in networkContext))
    ) {
      return Response.json(
        {
          success: false,
          error: "Invalid Network conversation scope",
          code: "invalid_network_scope",
        },
        { status: 400 },
      );
    }

    let verifiedNetworkAdmission: VerifiedNetworkAdmission | undefined;
    if (
      payload.operation !== "network-delivery" &&
      "trustedNetworkAdmission" in payload &&
      payload.trustedNetworkAdmission
    ) {
      verifiedNetworkAdmission = await verifyNetworkAdmissionEnvelope(
        payload.trustedNetworkAdmission,
        this.env,
      );
      const policy = parseNetworkAdmissionPolicy(
        this.env.NETWORK_OWNED_INGRESS_POLICY,
      );
      if (
        !verifiedNetworkAdmission ||
        !policy ||
        !("agent" in payload) ||
        !isCanonicalPersonalSharedAgent(payload.agent) ||
        (payload.operation !== "personal-bridge" &&
          payload.operation !== "personal-stream") ||
        validatedChannel?.type !== ChannelType.DM ||
        validatedChannel.source !==
          verifiedNetworkAdmission.ingress.transport ||
        payload.rpc.method !== "message.send" ||
        (payload.trustedUserUtterance ?? payload.rpc.params?.text) !==
          verifiedNetworkAdmission.ingress.message ||
        payload.rpc.params?.clientMessageId !==
          verifiedNetworkAdmission.ingress.messageId ||
        !networkAccountMatchesPolicy(
          {
            userId: payload.agent.user_id,
            organizationId: payload.agent.organization_id,
            agentId: payload.agent.id,
            roomId: String(payload.rpc.params?.roomId ?? payload.agent.id),
          },
          policy,
        )
      )
        return Response.json(
          { error: "Invalid Network capability" },
          { status: 403 },
        );
    }

    // Deletion fence: once the agent behind this room is purged, every later
    // operation (save, hydration, history read, forwarded turn) fails closed
    // instead of re-creating state for a deleted agent. The `delete` op stays
    // idempotent.
    if (payload.operation !== "delete" && (await this.deletionTombstone())) {
      return Response.json(
        {
          success: false,
          error: "This agent has been deleted.",
          code: "agent_deleted",
          retryable: false,
        },
        { status: 410 },
      );
    }
    if (payload.operation === "network-delivery")
      return await this.networkDelivery(payload, alarmKey);
    if (payload.operation === "push-list") {
      return Response.json({ tokens: await this.mobilePushTokens() });
    }
    if (payload.operation === "push-register") {
      const token = payload.token?.trim();
      if (
        payload.platform !== "ios" ||
        !token ||
        token.length > MAX_MOBILE_PUSH_TOKEN_CHARACTERS
      ) {
        return Response.json(
          { success: false, error: "Invalid mobile push registration" },
          { status: 400 },
        );
      }
      await this.registerMobilePushToken(payload.platform, token);
      return Response.json({ success: true }, { status: 201 });
    }
    if (payload.operation === "push-unregister") {
      const token = payload.token?.trim();
      if (!token || token.length > MAX_MOBILE_PUSH_TOKEN_CHARACTERS) {
        return Response.json(
          { success: false, error: "Invalid mobile push token" },
          { status: 400 },
        );
      }
      return Response.json({
        removed: await this.unregisterMobilePushToken(token),
      });
    }
    if (payload.operation === "push-dispatch") {
      if (
        !payload.message ||
        typeof payload.message.title !== "string" ||
        !payload.message.title.trim()
      ) {
        return Response.json(
          { success: false, error: "Invalid mobile push message" },
          { status: 400 },
        );
      }
      this.enqueueMobilePush(payload.message);
      return Response.json({ success: true }, { status: 202 });
    }
    const personal =
      payload.operation === "personal-bridge" ||
      payload.operation === "personal-stream" ||
      ("agentId" in payload &&
        typeof payload.agentId === "string" &&
        payload.agentId.startsWith("personal:"));
    const historyStore = this.historyStore(personal);
    const turnClaims = this.turnClaims();
    if (payload.operation === "provisional-convergence-reserve") {
      if (
        typeof payload.agentId !== "string" ||
        !payload.agentId.startsWith("personal:") ||
        typeof payload.token !== "string" ||
        payload.token.length === 0 ||
        typeof payload.holderId !== "string" ||
        payload.holderId.length === 0 ||
        typeof payload.leaseMs !== "number" ||
        !Number.isFinite(payload.leaseMs) ||
        payload.leaseMs <= 0
      ) {
        return Response.json(
          { success: false, code: "invalid_provisional_convergence" },
          { status: 400 },
        );
      }
      const cutover = await this.activeCutoverSeal();
      if (cutover) {
        return Response.json(
          {
            success: false,
            code: cutover.committed
              ? "personal_eliza_dedicated"
              : "personal_cutover_in_progress",
          },
          { status: cutover.committed ? 409 : 423 },
        );
      }
      if (await this.activeProvisionalConvergenceSeal()) {
        return Response.json(
          { success: false, code: "provisional_convergence_in_progress" },
          { status: 423 },
        );
      }
      const existing = await this.activeProvisionalConvergenceReservation();
      if (existing && existing.token !== payload.token) {
        return Response.json(
          { success: false, code: "provisional_convergence_in_progress" },
          { status: 423 },
        );
      }
      await this.state.storage.put(PROVISIONAL_CONVERGENCE_RESERVATION_KEY, {
        token: payload.token,
        holderIds: [
          ...new Set([...(existing?.holderIds ?? []), payload.holderId]),
        ],
        expiresAt: Math.max(
          existing?.expiresAt ?? 0,
          Date.now() + payload.leaseMs,
        ),
      } satisfies StoredProvisionalConvergenceReservation);
      return Response.json({ success: true });
    }
    if (payload.operation === "provisional-convergence-seal") {
      if (
        typeof payload.agentId !== "string" ||
        !payload.agentId.startsWith("personal:") ||
        typeof payload.targetAgentId !== "string" ||
        !payload.targetAgentId.startsWith("personal:") ||
        payload.agentId === payload.targetAgentId ||
        typeof payload.targetUserId !== "string" ||
        payload.targetUserId.length === 0 ||
        typeof payload.targetOrganizationId !== "string" ||
        payload.targetOrganizationId.length === 0 ||
        typeof payload.token !== "string" ||
        payload.token.length === 0 ||
        typeof payload.holderId !== "string" ||
        payload.holderId.length === 0 ||
        typeof payload.leaseMs !== "number" ||
        !Number.isFinite(payload.leaseMs) ||
        payload.leaseMs <= 0
      ) {
        return Response.json(
          { success: false, code: "invalid_provisional_convergence" },
          { status: 400 },
        );
      }
      const cutover = await this.activeCutoverSeal();
      if (cutover) {
        return Response.json(
          {
            success: false,
            code: cutover.committed
              ? "personal_eliza_dedicated"
              : "personal_cutover_in_progress",
          },
          { status: cutover.committed ? 409 : 423 },
        );
      }
      if (await this.activeProvisionalConvergenceReservation()) {
        return Response.json(
          { success: false, code: "provisional_convergence_in_progress" },
          { status: 423 },
        );
      }
      const alias =
        await this.state.storage.get<StoredProvisionalConvergenceAlias>(
          PROVISIONAL_CONVERGENCE_ALIAS_KEY,
        );
      if (alias) {
        if (
          alias.token !== payload.token ||
          alias.targetAgentId !== payload.targetAgentId ||
          alias.targetUserId !== payload.targetUserId ||
          alias.targetOrganizationId !== payload.targetOrganizationId
        ) {
          return Response.json(
            { success: false, code: "provisional_convergence_conflict" },
            { status: 409 },
          );
        }
        return Response.json({
          success: true,
          alreadyAliased: true,
          history: [],
        });
      }
      const existing = await this.activeProvisionalConvergenceSeal();
      if (
        existing &&
        (existing.token !== payload.token ||
          existing.targetAgentId !== payload.targetAgentId ||
          existing.targetUserId !== payload.targetUserId ||
          existing.targetOrganizationId !== payload.targetOrganizationId)
      ) {
        return Response.json(
          { success: false, code: "provisional_convergence_in_progress" },
          { status: 423 },
        );
      }
      const seal: StoredProvisionalConvergenceSeal = {
        token: payload.token,
        holderIds: [
          ...new Set([...(existing?.holderIds ?? []), payload.holderId]),
        ],
        targetAgentId: payload.targetAgentId,
        targetUserId: payload.targetUserId,
        targetOrganizationId: payload.targetOrganizationId,
        expiresAt: Math.max(
          existing?.expiresAt ?? 0,
          Date.now() + payload.leaseMs,
        ),
      };
      await this.state.storage.put(PROVISIONAL_CONVERGENCE_SEAL_KEY, seal);
      const history = await this.runWithBindings(async () => {
        const { sharedRuntimeChatService } = await import(
          "@elizaos/cloud-shared/lib/services/shared-runtime/shared-runtime-chat"
        );
        return await sharedRuntimeChatService.getHistory(
          payload.agentId,
          payload.agentId,
          historyStore,
        );
      });
      return Response.json({ success: true, alreadyAliased: false, history });
    }
    if (payload.operation === "provisional-convergence-import") {
      if (
        typeof payload.agentId !== "string" ||
        !payload.agentId.startsWith("personal:") ||
        typeof payload.token !== "string" ||
        payload.token.length === 0 ||
        typeof payload.holderId !== "string" ||
        payload.holderId.length === 0 ||
        !Array.isArray(payload.history)
      ) {
        return Response.json(
          { success: false, code: "invalid_provisional_convergence" },
          { status: 400 },
        );
      }
      const cutover = await this.activeCutoverSeal();
      if (cutover) {
        return Response.json(
          {
            success: false,
            code: cutover.committed
              ? "personal_eliza_dedicated"
              : "personal_cutover_in_progress",
          },
          { status: cutover.committed ? 409 : 423 },
        );
      }
      const reservation = await this.activeProvisionalConvergenceReservation();
      if (
        reservation?.token !== payload.token ||
        !reservation.holderIds.includes(payload.holderId)
      ) {
        return Response.json(
          { success: false, code: "provisional_convergence_not_reserved" },
          { status: 409 },
        );
      }
      const markerKey = `${PROVISIONAL_CONVERGENCE_IMPORT_PREFIX}${payload.token}`;
      if (await this.state.storage.get<boolean>(markerKey)) {
        return Response.json({ success: true, alreadyImported: true });
      }
      await historyStore.merge(
        payload.agentId,
        payload.agentId,
        payload.history,
      );
      await this.state.storage.put(markerKey, true);
      return Response.json({ success: true, alreadyImported: false });
    }
    if (payload.operation === "provisional-convergence-alias") {
      if (
        typeof payload.token !== "string" ||
        payload.token.length === 0 ||
        typeof payload.targetAgentId !== "string" ||
        !payload.targetAgentId.startsWith("personal:") ||
        typeof payload.targetUserId !== "string" ||
        payload.targetUserId.length === 0 ||
        typeof payload.targetOrganizationId !== "string" ||
        payload.targetOrganizationId.length === 0
      ) {
        return Response.json(
          { success: false, code: "invalid_provisional_convergence" },
          { status: 400 },
        );
      }
      const existingAlias =
        await this.state.storage.get<StoredProvisionalConvergenceAlias>(
          PROVISIONAL_CONVERGENCE_ALIAS_KEY,
        );
      if (
        existingAlias &&
        (existingAlias.token !== payload.token ||
          existingAlias.targetAgentId !== payload.targetAgentId ||
          existingAlias.targetUserId !== payload.targetUserId ||
          existingAlias.targetOrganizationId !== payload.targetOrganizationId)
      ) {
        return Response.json(
          { success: false, code: "provisional_convergence_conflict" },
          { status: 409 },
        );
      }
      if (existingAlias) {
        return Response.json({ success: true });
      }
      const activeSeal = await this.activeProvisionalConvergenceSeal();
      if (
        !activeSeal ||
        activeSeal.token !== payload.token ||
        activeSeal.targetAgentId !== payload.targetAgentId ||
        activeSeal.targetUserId !== payload.targetUserId ||
        activeSeal.targetOrganizationId !== payload.targetOrganizationId
      ) {
        return Response.json(
          { success: false, code: "provisional_convergence_not_prepared" },
          { status: 409 },
        );
      }
      await this.state.storage.put(PROVISIONAL_CONVERGENCE_ALIAS_KEY, {
        token: payload.token,
        targetAgentId: payload.targetAgentId,
        targetUserId: payload.targetUserId,
        targetOrganizationId: payload.targetOrganizationId,
      } satisfies StoredProvisionalConvergenceAlias);
      await this.state.storage.delete(PROVISIONAL_CONVERGENCE_SEAL_KEY);
      return Response.json({ success: true });
    }
    if (payload.operation === "provisional-convergence-release") {
      if (
        typeof payload.token !== "string" ||
        payload.token.length === 0 ||
        typeof payload.holderId !== "string" ||
        payload.holderId.length === 0
      ) {
        return Response.json(
          { success: false, code: "invalid_provisional_convergence" },
          { status: 400 },
        );
      }
      const activeSeal = await this.activeProvisionalConvergenceSeal();
      if (activeSeal?.token === payload.token) {
        const holderIds = activeSeal.holderIds.filter(
          (holderId) => holderId !== payload.holderId,
        );
        if (holderIds.length === 0) {
          await this.state.storage.delete(PROVISIONAL_CONVERGENCE_SEAL_KEY);
        } else {
          await this.state.storage.put(PROVISIONAL_CONVERGENCE_SEAL_KEY, {
            ...activeSeal,
            holderIds,
          } satisfies StoredProvisionalConvergenceSeal);
        }
      }
      const reservation = await this.activeProvisionalConvergenceReservation();
      if (reservation?.token === payload.token) {
        const holderIds = reservation.holderIds.filter(
          (holderId) => holderId !== payload.holderId,
        );
        if (holderIds.length === 0) {
          await this.state.storage.delete(
            PROVISIONAL_CONVERGENCE_RESERVATION_KEY,
          );
        } else {
          await this.state.storage.put(
            PROVISIONAL_CONVERGENCE_RESERVATION_KEY,
            {
              ...reservation,
              holderIds,
            } satisfies StoredProvisionalConvergenceReservation,
          );
        }
      }
      return Response.json({ success: true });
    }

    const convergenceAlias =
      await this.state.storage.get<StoredProvisionalConvergenceAlias>(
        PROVISIONAL_CONVERGENCE_ALIAS_KEY,
      );
    if (convergenceAlias && payload.operation !== "delete") {
      return await this.forwardToConvergedPersonalEliza(
        payload,
        convergenceAlias,
        request.signal,
      );
    }
    const convergenceSeal = await this.activeProvisionalConvergenceSeal();
    const convergenceReservation =
      await this.activeProvisionalConvergenceReservation();
    if (convergenceSeal || convergenceReservation) {
      return Response.json(
        {
          success: false,
          error: "Personal history is being linked. Retry shortly.",
          code: "personal_convergence_in_progress",
          retryable: true,
        },
        { status: 423, headers: { "Retry-After": "1" } },
      );
    }
    if (payload.operation === "lifecycle") {
      if (
        !payload.event?.id?.trim() ||
        !payload.event.content?.trim() ||
        !Number.isFinite(payload.event.createdAt)
      ) {
        return Response.json(
          { success: false, code: "invalid_lifecycle_event" },
          { status: 400 },
        );
      }
      await this.runWithBindings(async () => {
        const { sharedRuntimeChatService } = await import(
          "@elizaos/cloud-shared/lib/services/shared-runtime/shared-runtime-chat"
        );
        await sharedRuntimeChatService.recordLifecycleEvent(
          payload.agentId,
          payload.roomId,
          {
            id: payload.event.id,
            role: "system",
            content: payload.event.content,
            createdAt: payload.event.createdAt,
          },
          historyStore,
        );
      });
      return Response.json({ success: true });
    }
    if (payload.operation === "prewarm") {
      return this.deferredPrewarmResponse(
        payload.agentId,
        payload.roomId,
        payload.startEmpty === true,
      );
    }
    if (payload.operation === "cutover-seal") {
      if (
        payload.fallback !== undefined &&
        (!payload.fallback ||
          typeof payload.fallback !== "object" ||
          typeof payload.fallback.id !== "string" ||
          !payload.fallback.id ||
          payload.fallback.roomId !== payload.roomId ||
          !Number.isSafeInteger(payload.fallback.generation) ||
          payload.fallback.generation < 1 ||
          !Number.isSafeInteger(payload.fallback.revision) ||
          payload.fallback.revision < 1)
      ) {
        return Response.json(
          { success: false, code: "invalid_fallback_seal" },
          { status: 400 },
        );
      }
      const existing = await this.activeCutoverSeal();
      if (
        existing &&
        (existing.token !== payload.token || existing.recoveryBlocked)
      ) {
        return Response.json(
          {
            success: false,
            code: existing.committed
              ? "personal_eliza_dedicated"
              : "personal_cutover_in_progress",
          },
          { status: existing.committed ? 409 : 423 },
        );
      }
      const seal: StoredCutoverSeal = {
        token: payload.token,
        expiresAt: Date.now() + payload.leaseMs,
        committed: existing?.committed ?? false,
        organizationId: payload.organizationId,
        userId: payload.userId,
        sourceAgentId: payload.agentId,
        dedicatedAgentId: payload.dedicatedAgentId,
        ...(payload.fallback ? { fallback: payload.fallback } : {}),
      };
      await this.state.storage.put(CUTOVER_SEAL_KEY, seal);
      try {
        const history = await this.runWithBindings(async () => {
          const { sharedRuntimeChatService } = await import(
            "@elizaos/cloud-shared/lib/services/shared-runtime/shared-runtime-chat"
          );
          return await sharedRuntimeChatService.getHistory(
            payload.agentId,
            payload.roomId,
            historyStore,
          );
        });
        return Response.json({ success: true, history });
      } catch (error) {
        const current = await this.activeCutoverSeal();
        if (
          current?.token === payload.token &&
          !current.committed &&
          !current.fallback
        ) {
          await this.state.storage.delete(CUTOVER_SEAL_KEY);
        }
        throw error;
      }
    }
    if (payload.operation === "cutover-release") {
      const existing = await this.activeCutoverSeal();
      if (existing?.token === payload.token && existing.fallback) {
        return Response.json(
          { success: false, code: "fallback_recovery_seal_owned_by_revision" },
          { status: 409 },
        );
      }
      if (
        existing?.token === payload.token &&
        !existing.committed &&
        !existing.fallback
      ) {
        await this.state.storage.delete(CUTOVER_SEAL_KEY);
      }
      return Response.json({ success: true });
    }
    if (payload.operation === "cutover-commit") {
      const existing = await this.activeCutoverSeal();
      if (
        !existing ||
        existing.token !== payload.token ||
        existing.recoveryBlocked
      ) {
        return Response.json(
          { success: false, code: "personal_cutover_seal_lost" },
          { status: 409 },
        );
      }
      await this.state.storage.put(CUTOVER_SEAL_KEY, {
        ...existing,
        committed: true,
      } satisfies StoredCutoverSeal);
      return Response.json({ success: true });
    }
    if (payload.operation === "history") {
      const history = await this.runWithBindings(async () => {
        const { sharedRuntimeChatService } = await import(
          "@elizaos/cloud-shared/lib/services/shared-runtime/shared-runtime-chat"
        );
        return await sharedRuntimeChatService.getHistory(
          payload.agentId,
          payload.roomId,
          historyStore,
        );
      });
      return Response.json({ history });
    }

    // #17006: purge all DO-stored conversation state for this agent's room.
    // Dispatched from agent deletion (purgeSharedConversationRooms) after the
    // Postgres mirror rows are dropped; also cancels a pending mirror-retry
    // alarm so a queued retry cannot fire against the emptied room.
    if (payload.operation === "delete") {
      await this.runAlarmMutation(async () => {
        // Existing keys + tombstone must commit together: a crash between a
        // deleteAll and a separate put would leave an empty but unfenced room
        // that stale clients could hydrate again. DurableObjectTransaction has
        // no deleteAll, so delete its key snapshot in API-sized batches.
        await this.state.storage.transaction(async (txn) => {
          const cleanup =
            await txn.get<StoredAlarmDeadlines>(ALARM_DEADLINES_KEY);
          const keys = [...(await txn.list()).keys()].filter(
            (key) =>
              key !== "owner-model-capture-sessions" &&
              !key.startsWith("owner-model-capture-budget:"),
          );
          for (let offset = 0; offset < keys.length; offset += 128) {
            await txn.delete(keys.slice(offset, offset + 128));
          }
          if (cleanup?.ownerCaptureCleanupAt !== undefined) {
            await txn.put(ALARM_DEADLINES_KEY, {
              ownerCaptureCleanupAt: cleanup.ownerCaptureCleanupAt,
            } satisfies StoredAlarmDeadlines);
          }
          await txn.put(DELETION_TOMBSTONE_KEY, {
            agentId: payload.agentId,
            deletedAt: Date.now(),
          } satisfies StoredDeletionTombstone);
        });
        const captureDeadline =
          await this.state.storage.get<StoredAlarmDeadlines>(
            ALARM_DEADLINES_KEY,
          );
        if (captureDeadline?.ownerCaptureCleanupAt !== undefined)
          await this.state.storage.setAlarm(
            captureDeadline.ownerCaptureCleanupAt,
          );
        else await this.state.storage.deleteAlarm();
        this.conversation = null;
      });
      // The caller deletes Postgres first, but an already-running mirror can
      // land in the network gap before this tombstone. Purge again from inside
      // the fenced DO operation; retries are intentionally idempotent.
      await this.runWithBindings(async () => {
        const { sharedRuntimeHistoryRepository } = await import(
          "@elizaos/cloud-shared/db/repositories/shared-runtime-history"
        );
        await sharedRuntimeHistoryRepository.deleteByAgent(payload.agentId);
      });
      return Response.json({ success: true });
    }

    const cutoverSeal = await this.activeCutoverSeal();
    if (cutoverSeal) {
      return Response.json(
        {
          success: false,
          error: cutoverSeal.committed
            ? "This personal Eliza is active on Dedicated."
            : "Dedicated cutover is finishing. Retry this turn shortly.",
          code: cutoverSeal.committed
            ? "personal_eliza_dedicated"
            : "personal_cutover_in_progress",
          retryable: !cutoverSeal.committed,
        },
        {
          status: cutoverSeal.committed ? 409 : 423,
          headers: cutoverSeal.committed ? {} : { "Retry-After": "1" },
        },
      );
    }

    return await this.runWithBindings(async () => {
      const { sharedRuntimeChatService, sharedRuntimeRoomKey } = await import(
        "@elizaos/cloud-shared/lib/services/shared-runtime/shared-runtime-chat"
      );
      const agent =
        payload.operation === "personal-bridge" ||
        payload.operation === "personal-stream"
          ? payload.agent
          : (
              await import(
                "@elizaos/cloud-shared/lib/services/shared-runtime/cached-agent-dates"
              )
            ).rehydrateCachedAgentDates(payload.agent);
      if (personal) await this.rememberPersonalOwner(agent);
      const executionCtx = {
        waitUntil: (promise: Promise<unknown>) => this.state.waitUntil(promise),
      };
      if (
        payload.operation === "stream" ||
        payload.operation === "personal-stream"
      ) {
        return await sharedRuntimeChatService.stream(agent, payload.rpc, {
          abortSignal: request.signal,
          traceId: payload.traceId,
          executionCtx,
          historyStore,
          turnClaims,
          funding: personal ? "platform" : "organization-credits",
          trustedMessageRole: payload.trustedMessageRole,
          trustedHistoryCutoffAt: payload.trustedHistoryCutoffAt,
          transientInput: payload.transientInput,
          trustedUserUtterance: payload.trustedUserUtterance,
          channel: validatedChannel,
          ...(networkContext ? { trustedNetworkContext: networkContext } : {}),
          ...(verifiedNetworkAdmission
            ? { trustedNetworkAdmission: verifiedNetworkAdmission }
            : {}),
          ...(personal && "trustedNetworkTurn" in payload
            ? { trustedNetworkTurn: payload.trustedNetworkTurn }
            : {}),
          ...(personal && validatedAccountState
            ? { trustedAccountState: validatedAccountState }
            : {}),
          mobilePushDispatch: personal
            ? async (message: MobilePushMessage) => {
                this.enqueueMobilePush(message);
              }
            : undefined,
        });
      }
      let ownerCapture:
        | Awaited<ReturnType<typeof reserveOwnerModelCapture>>
        | undefined;
      const capturePolicy = parseOwnerCapturePolicy(
        this.env.SHARED_OWNER_MODEL_CAPTURE_POLICY,
      );
      if (
        capturePolicy &&
        payload.rpc.method === "message.send" &&
        personal &&
        isCanonicalPersonalSharedAgent(agent) &&
        (validatedChannel?.type ?? ChannelType.DM) === ChannelType.DM &&
        this.env.BLOB
      ) {
        const channelId = sharedRuntimeRoomKey(
          agent.id,
          payload.rpc.params?.roomId,
          payload.rpc.params?.userId,
        );
        const roomId = sharedRuntimeConversationRoomId(channelId);
        const { supportsCanonicalOwnerCapture } = await import(
          "@elizaos/cloud-shared/lib/services/shared-runtime/shared-eliza-runtime"
        );
        if (supportsCanonicalOwnerCapture()) {
          try {
            ownerCapture = await reserveOwnerModelCapture({
              policyValue: this.env.SHARED_OWNER_MODEL_CAPTURE_POLICY,
              verifiedPersonalShared: true,
              requiresSessionContext: true,
              scope: {
                organizationId: agent.organization_id,
                userId: agent.user_id,
                roomId,
                traceId: payload.traceId ?? "",
              },
              storage: this.state.storage,
              bucket: this.env.BLOB,
              waitUntil: (work) => this.state.waitUntil(work),
            });
            if (
              ownerCapture.capture &&
              ownerCapture.cleanupAt &&
              ownerCapture.sessionCreated
            ) {
              await this.updateAlarmDeadlines((deadlines) => ({
                ...deadlines,
                ownerCaptureCleanupAt: Math.min(
                  deadlines.ownerCaptureCleanupAt ?? Infinity,
                  ownerCapture!.cleanupAt!,
                ),
              }));
              await this.state.storage.put(
                `owner-capture-context:${capturePolicy.sessionId}`,
                {
                  agentId: agent.id,
                  channelId,
                  roomId,
                  organizationId: agent.organization_id,
                  userId: agent.user_id,
                  channelType: ChannelType.DM,
                },
              );
            }
          } catch {
            ownerCapture = undefined;
          }
        }
      }
      let result: Awaited<ReturnType<typeof sharedRuntimeChatService.bridge>>;
      try {
        result = await sharedRuntimeChatService.bridge(agent, payload.rpc, {
          ownerCapture: ownerCapture?.capture,
          ...(networkContext ? { trustedNetworkContext: networkContext } : {}),
          ...(verifiedNetworkAdmission
            ? { trustedNetworkAdmission: verifiedNetworkAdmission }
            : {}),
          ...(personal && "trustedNetworkTurn" in payload
            ? { trustedNetworkTurn: payload.trustedNetworkTurn }
            : {}),
          abortSignal: request.signal,
          traceId: payload.traceId,
          executionCtx,
          historyStore,
          turnClaims,
          funding: personal ? "platform" : "organization-credits",
          trustedMessageRole: payload.trustedMessageRole,
          trustedHistoryCutoffAt: payload.trustedHistoryCutoffAt,
          transientInput: payload.transientInput,
          trustedUserUtterance: payload.trustedUserUtterance,
          channel: validatedChannel,
          ...(personal && validatedAccountState
            ? { trustedAccountState: validatedAccountState }
            : {}),
          mobilePushDispatch: personal
            ? async (message: MobilePushMessage) => {
                this.enqueueMobilePush(message);
              }
            : undefined,
        });
      } catch (error) {
        observeOwnerCapture(ownerCapture?.capture, (capture) =>
          capture.finish({ boundary: "cloud-bridge", outcome: "failed" }),
        );
        throw error;
      }
      observeOwnerCapture(ownerCapture?.capture, (capture) =>
        capture.finish({ boundary: "cloud-bridge-response-ready", result }),
      );
      const response = Response.json(result);
      // A bridge result is complete before this response exists. Releasing the
      // room here avoids coupling later turns to whether a nested Worker fetch
      // happens to pull the small JSON body promptly; only live SSE streams
      // need to retain serialization until their body is consumed.
      response.headers.set(RELEASE_QUEUE_BEFORE_BODY_HEADER, "before-body");
      return response;
    });
  }

  private releaseWhenConsumed(
    response: Response,
    release: () => void,
  ): Response {
    if (!response.body) {
      release();
      return response;
    }
    const reader = response.body.getReader();
    // Stall backstop: a client that stops pulling would otherwise hold the
    // room queue forever. The watchdog is refreshed on every consumed chunk;
    // on a stall it FIRST cancels the upstream reader — fencing the wedged
    // turn so it cannot keep writing — and only then releases serialization.
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      release();
    };
    const cancelOffQueue = (reason: string): void => {
      // Calling reader.cancel synchronously fences the old generation before
      // the room queue advances. Its promise includes interrupted-history and
      // billing finalization, which can cross storage/provider boundaries and
      // must not hold later realtime turns behind the coordinator deadline.
      const cancellation = reader.cancel(reason);
      const cancellationOutcome = cancellation.then(
        () => null,
        (error: unknown) => error,
      );
      const checkpoint = this.pendingHistoryCheckpoint;
      this.state.waitUntil(
        (async () => {
          let checkpointLanded = false;
          try {
            // Only the lossless interrupted-turn checkpoint holds admission.
            // Full history merge, billing, and provider teardown remain off
            // queue after a restart-safe recovery record exists.
            await checkpoint;
            checkpointLanded = true;
            settle();
            const cancellationError = await cancellationOutcome;
            if (cancellationError !== null) throw cancellationError;
          } catch (error) {
            // error-policy:J7 a failed checkpoint keeps this object fail-closed;
            // Workers resets it after the failed storage output gate, and the
            // next instance admits only from the prior durable snapshot.
            const { logger } = await import(
              "@elizaos/cloud-shared/lib/utils/logger"
            );
            logger.warn(
              "[SharedRuntimeConversation] off-queue stream cancellation failed",
              {
                reason,
                phase: checkpointLanded ? "finalization" : "checkpoint",
                error: error instanceof Error ? error.message : String(error),
              },
            );
            if (!checkpointLanded) throw error;
          }
        })(),
      );
    };
    const armStallTimer = () => {
      if (settled) return;
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        cancelOffQueue("shared-runtime room stream stalled past backstop");
      }, this.streamStallTimeoutMs);
    };
    armStallTimer();
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const next = await reader.read();
          if (next.done) {
            settle();
            controller.close();
            return;
          }
          armStallTimer();
          controller.enqueue(next.value);
        } catch (error) {
          // error-policy:J1 the response-stream boundary must release the
          // conversation lock before surfacing a read failure to the caller.
          settle();
          controller.error(error);
        }
      },
      cancel: (reason) => {
        cancelOffQueue(String(reason));
      },
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  async fetch(request: Request): Promise<Response> {
    return this.#queueRequest(request);
  }

  async #queueRequest(request: Request, alarmKey?: string): Promise<Response> {
    const previous = this.queue;
    let release = () => {};
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;

    try {
      const response = await this.handle(request, alarmKey);
      if (
        response.headers.get(RELEASE_QUEUE_BEFORE_BODY_HEADER) === "before-body"
      ) {
        response.headers.delete(RELEASE_QUEUE_BEFORE_BODY_HEADER);
        release();
        return response;
      }
      return this.releaseWhenConsumed(response, release);
    } catch (error) {
      // error-policy:J1 the Durable Object transport boundary translates cache
      // warming, turn failure classification, and credit insufficiency into
      // structured responses (class identity cannot survive the stub fetch
      // boundary); every other failure remains observable to Workers.
      release();
      if (error instanceof Error && error.name === "SharedTurnConflictError") {
        return Response.json(
          {
            success: false,
            error: error.message,
            code: "client_message_conflict",
            retryable: false,
          },
          { status: 409 },
        );
      }
      if (
        error instanceof ConversationCacheWarmingError ||
        (error instanceof Error &&
          error.name === "SharedRuntimeCacheWarmingError")
      ) {
        return Response.json(
          {
            success: false,
            error: error.message,
            code: "conversation_cache_warming",
            retryable: true,
          },
          { status: 503, headers: { "Retry-After": "1" } },
        );
      }
      if (error instanceof SharedRuntimeTurnError) {
        return Response.json(
          {
            success: false,
            error: "Shared runtime turn failed.",
            code: "shared_runtime_turn_failed",
            failureName: error.failureName,
            retryable: error.retryable,
            ...(error.failureDiagnostic
              ? { failureDiagnostic: error.failureDiagnostic }
              : {}),
          },
          { status: error.retryable ? 503 : 500 },
        );
      }
      const { InsufficientCreditsError, RateLimitError } = await import(
        "@elizaos/cloud-shared/lib/api/errors"
      );
      if (error instanceof RateLimitError) {
        return Response.json(
          {
            success: false,
            error: error.message,
            code: "rate_limit_exceeded",
            retryable: true,
          },
          {
            status: 429,
            headers: {
              "Retry-After": String(error.retryAfter ?? 60),
            },
          },
        );
      }
      if (error instanceof InsufficientCreditsError) {
        return Response.json(
          {
            success: false,
            error: error.message,
            code: "insufficient_credits",
            retryable: false,
          },
          { status: 402 },
        );
      }
      throw error;
    }
  }

  /**
   * Drop a mirror-confirmed idle conversation window so the Postgres mirror
   * becomes the sole copy; the next request re-hydrates through the existing
   * cold-migration path, so expiry is loss-free. A still-dirty snapshot is
   * hard-retained: the mirror is retried and expiry re-armed instead.
   */
  private async expireIdleConversation(dueAt: number): Promise<void> {
    const storage = this.state.storage;
    const deadlines =
      await storage.get<StoredAlarmDeadlines>(ALARM_DEADLINES_KEY);
    if (deadlines?.idleExpiryAt !== dueAt) return;

    const snapshot = await storage.get<StoredConversation>(CONVERSATION_KEY);
    if (snapshot?.dirty && !snapshot.agentId.startsWith("personal:")) {
      await this.scheduleMirror(snapshot);
    }

    await this.runAlarmMutation(async () => {
      const retired = await storage.transaction(async (txn) => {
        const currentDeadlines =
          await txn.get<StoredAlarmDeadlines>(ALARM_DEADLINES_KEY);
        if (currentDeadlines?.idleExpiryAt !== dueAt) return;

        const current = await txn.get<StoredConversation>(CONVERSATION_KEY);
        const { idleExpiryAt: _due, ...rest } = currentDeadlines;
        if (!current || current.agentId.startsWith("personal:")) {
          await this.writeAlarmDeadlines(txn, rest);
          return;
        }
        // A save can commit while the mirror is pending, before its alarm
        // refresh reaches this queue. Give that snapshot a full idle period.
        const replaced =
          current.agentId !== snapshot?.agentId ||
          current.channelId !== snapshot?.channelId ||
          current.version !== snapshot?.version;
        if (replaced || current.dirty) {
          await this.writeAlarmDeadlines(txn, {
            ...rest,
            idleExpiryAt:
              Date.now() + (replaced ? IDLE_EXPIRY_MS : RETRY_DELAY_MS),
          });
          return;
        }
        // Only the matching, mirror-confirmed snapshot can retire its replay
        // claims. The deadline, rows and alarm settle in one local transaction.
        await txn.delete([CONVERSATION_KEY, TURN_CLAIMS_KEY]);
        await this.writeAlarmDeadlines(txn, rest);
        return current;
      });
      if (retired && this.conversation?.version === retired.version) {
        this.conversation = undefined;
      }
    });
  }

  async alarm(): Promise<void> {
    const deleted = await this.deletionTombstone();
    const deadlines =
      await this.state.storage.get<StoredAlarmDeadlines>(ALARM_DEADLINES_KEY);
    if (!deadlines) {
      // Pre-deadline deployments armed the alarm directly for mirror retry;
      // honor that contract for rooms that carried one across the upgrade.
      const snapshot =
        this.conversation ??
        (await this.state.storage.get<StoredConversation>(CONVERSATION_KEY));
      if (snapshot?.dirty) {
        await this.scheduleMirror(snapshot);
      }
      return;
    }
    const now = Date.now();
    if (
      typeof deadlines.ownerCaptureCleanupAt === "number" &&
      deadlines.ownerCaptureCleanupAt <= now &&
      this.env.BLOB
    ) {
      const cleanup = await this.runWithBindings(() =>
        cleanupDueOwnerCaptures({
          storage: this.state.storage,
          bucket: this.env.BLOB!,
        }),
      );
      await this.updateAlarmDeadlines(
        ({ ownerCaptureCleanupAt: _done, ...rest }) => ({
          ...rest,
          ...(cleanup.nextDeadline === undefined
            ? {}
            : { ownerCaptureCleanupAt: cleanup.nextDeadline }),
        }),
      );
      if (cleanup.cleanupExhausted > 0) {
        try {
          const { logger } = await import(
            "@elizaos/cloud-shared/lib/utils/logger"
          );
          logger.audit(
            "[SharedRuntimeConversation] owner capture cleanup exhausted",
            { count: cleanup.cleanupExhausted },
          );
        } catch {
          /* Reporting never changes retention fencing or cleanup status. */
        }
      }
    }
    if (deleted) return;
    if (
      typeof deadlines.networkDeliveryRetryAt === "number" &&
      deadlines.networkDeliveryRetryAt <= now
    ) {
      await this.updateAlarmDeadlines(
        ({ networkDeliveryRetryAt: _due, ...rest }) => rest,
      );
      const key = await this.state.storage.get<string>(
        NETWORK_DELIVERY_ACTIVE_KEY,
      );
      const intent = key
        ? await this.state.storage.get<NetworkDeliveryIntent>(key)
        : undefined;
      if (intent) {
        const agentId = personalSharedAgentId(intent.delivery);
        const personal = intent.delivery.project === "eliza-app";
        const recovered = await this.#queueRequest(
          new Request(
            "https://shared-runtime.internal/network-delivery-recovery",
            {
              method: "POST",
              body: JSON.stringify({
                operation: "network-delivery",
                agentId,
                roomId: agentId,
                delivery: intent.delivery,
                ...(personal ? { reconcileOnly: true } : {}),
              }),
            },
          ),
          personal ? key : undefined,
        );
        await recovered.body?.cancel();
        if (recovered.status >= 500)
          await this.updateAlarmDeadlines((current) => ({
            ...current,
            networkDeliveryRetryAt: Date.now() + RETRY_DELAY_MS,
          }));
      } else if (key) {
        await this.state.storage.delete(NETWORK_DELIVERY_ACTIVE_KEY);
      }
    }
    if (
      typeof deadlines.networkDeliveryAckRetryAt === "number" &&
      deadlines.networkDeliveryAckRetryAt <= now
    ) {
      await this.updateAlarmDeadlines(
        ({ networkDeliveryAckRetryAt: _due, ...rest }) => rest,
      );
      for (const key of (await this.state.storage.get<string[]>(
        NETWORK_DELIVERY_ACK_KEY,
      )) ?? []) {
        const intent = await this.state.storage.get<NetworkDeliveryIntent>(key);
        if (intent?.state === "complete" && intent.serviceReceiptPending) {
          const agentId = personalSharedAgentId(intent.delivery);
          const response = await this.#queueRequest(
            new Request(
              "https://shared-runtime.internal/network-service-receipt-recovery",
              {
                method: "POST",
                body: JSON.stringify({
                  operation: "network-delivery",
                  agentId,
                  roomId: agentId,
                  delivery: intent.delivery,
                  reconcileOnly: true,
                }),
              },
            ),
            intent.delivery.project === "eliza-app" ? key : undefined,
          );
          await response.body?.cancel();
          if (response.status >= 500)
            await this.updateAlarmDeadlines((current) => ({
              ...current,
              networkDeliveryAckRetryAt: Date.now() + RETRY_DELAY_MS,
            }));
        }
      }
    }
    if (
      typeof deadlines.mirrorRetryAt === "number" &&
      deadlines.mirrorRetryAt <= now
    ) {
      await this.updateAlarmDeadlines(
        ({ mirrorRetryAt: _due, ...rest }) => rest,
      );
      const snapshot =
        this.conversation ??
        (await this.state.storage.get<StoredConversation>(CONVERSATION_KEY));
      if (snapshot?.dirty) {
        await this.scheduleMirror(snapshot);
      }
    }
    if (
      typeof deadlines.idleExpiryAt === "number" &&
      deadlines.idleExpiryAt <= now
    ) {
      await this.expireIdleConversation(deadlines.idleExpiryAt);
    } else {
      // A retried or early wake-up must not orphan future deadlines: re-arm
      // the alarm to the earliest one that remains.
      await this.updateAlarmDeadlines((current) => current);
    }
  }
}
