import { reserveControlExposure } from "@elizaos/cloud-shared/lib/services/inference-exposure";
import {
  isFishRealtimeTtsEnabled,
  isFishAudioDataGovernanceApproved,
} from "@elizaos/cloud-shared/lib/voice-session/config";
import { getVoiceSessionRegistry } from "@elizaos/cloud-shared/lib/voice-session/session-registry";
import { hostedVoiceLimits } from "./public-inference-exposure";
import {
  CARTESIA_PUBLISHED_USD_PER_CREDIT,
  parseCartesiaUsdPerCredit,
} from "../v1/voice/stt/cartesia-pricing";
import type { ProviderSocketBudget } from "../v1/voice/session/lib/provider-socket-factory";
import { createHash } from "node:crypto";
import { runWithCloudBindingsAsync } from "@elizaos/cloud-shared/lib/runtime/cloud-bindings";
import {
  createDurableVoiceUsageStore,
  type VoiceUsageStore,
} from "@elizaos/cloud-shared/lib/services/voice-usage-meter";
import { resolveVoiceUsageLimits } from "@elizaos/cloud-shared/lib/voice-session/config";
import type { VoiceSessionTokenClaims } from "@elizaos/cloud-shared/lib/voice-session/jwt";

import type { Bindings } from "@elizaos/cloud-shared/types/cloud-worker-env";
import type { InternalElizaConversationFetch } from "../v1/voice/session/lib/internal-eliza-conversation-fetch";

import type { GenerativeRouteCaller } from "./lib/generative-route-auth";
import { observedSpeechWindows } from "./speech-relay-observed";

interface Issue {
  sessionId: string;
  jti: string;
  expiresAt: number;
  agentId: string;
  conversationId: string;
  caller: GenerativeRouteCaller;
  mobileCredential?: boolean;
}
type Owner = Pick<
  VoiceSessionTokenClaims,
  "sessionId" | "userId" | "organizationId"
> & { jti: string; expiresAt: number };
export interface HostedVoiceControl {
  claims: VoiceSessionTokenClaims;
  expiresAt: number;
  standingUntil(): number;
  claim(jti: string): boolean;
  socket(server: {
    close(code?: number, reason?: string): void;
    addEventListener(type: "close", cb: () => void): void;
  }): void;
  defer(promise: Promise<unknown>): void;
  conversation: InternalElizaConversationFetch;
  providerSocket(kind: "ink" | "sonic" | "fish"): ProviderSocketBudget;
  usageStore: VoiceUsageStore;
  afterTurn(): void;
  finish(): void;
}

/** A minted capability belongs to the issuing live object. Eviction requires a new mint. */
export class HostedVoiceConnection {
  private control?: HostedVoiceControl;
  private owner?: Owner;
  private active = false;
  private closed = false;
  private pendingSocket?: { close(code?: number, reason?: string): void };

  constructor(
    private state: DurableObjectState,
    private env: Bindings,
  ) {}

  private inScope<T>(work: () => Promise<T>): Promise<T> {
    return runWithCloudBindingsAsync(this.env as Record<string, unknown>, work);
  }

  private async issue(input: Issue): Promise<Response> {
    if (
      this.state.id.name !== input.sessionId ||
      !input.caller?.credential ||
      !input.agentId ||
      !input.conversationId ||
      !input.jti ||
      !input.sessionId ||
      !Number.isSafeInteger(input.expiresAt) ||
      input.expiresAt <= Date.now() ||
      input.expiresAt > Date.now() + 120000
    )
      return new Response(null, { status: 400 });
    const budget = hostedVoiceLimits(this.env.PUBLIC_INFERENCE_EXPOSURE_LIMITS);
    if (!budget) return new Response(null, { status: 503 });
    const { sessionId, jti } = input;
    const now = Date.now();
    const dayEnd = now - (now % 86_400_000) + 86_400_000;
    const expiresAt = Math.min(input.expiresAt, dayEnd);
    const { user } = input.caller;
    const owner: Owner = {
      sessionId,
      jti,
      expiresAt,
      userId: user.id,
      organizationId: user.organization_id,
    };
    const assigned = await this.state.storage.transaction(async (storage) => {
      if (await storage.get("owner")) return false;
      await storage.put("owner", owner);
      await storage.setAlarm(expiresAt);
      return true;
    });
    if (!assigned) return new Response(null, { status: 409 });
    this.owner = owner;
    const claims: VoiceSessionTokenClaims = {
      sessionId,
      userId: user.id,
      organizationId: user.organization_id,
      agentId: input.agentId,
      conversationId: input.conversationId,
    };
    const scope = {
      organizationId: claims.organizationId,
      userId: claims.userId,
    };
    const ticket = {
      sessionId,
      tokenDigest: createHash("sha256").update(jti).digest("hex"),
      expiresAt,
      caller: input.caller,
      ...(input.mobileCredential ? { mobileCredential: true as const } : {}),
    };
    const admission = observedSpeechWindows(ticket, expiresAt, this.env);
    const defer = (work: Promise<unknown>) => this.state.waitUntil(work);
    const { createInternalElizaConversationFetchFactory } = await import(
      "../v1/voice/session/lib/internal-eliza-conversation-fetch"
    );
    let beforeTurn: () => void = () => {
      throw Error("Hosted voice has not been admitted");
    };
    const conversation = createInternalElizaConversationFetchFactory(
      this.env,
      { waitUntil: defer },
      true,
      () => beforeTurn(),
    )(claims);
    const [standing] = await Promise.all([
      admission.refresh(),
      conversation.prewarm(),
    ]);
    if (this.closed || Date.now() >= expiresAt)
      return new Response(null, { status: 410 });
    if (!standing || standing.funding.billingHold !== false)
      return new Response(null, { status: 403 });
    const funding = standing.funding;
    const remaining = funding.subscriptionFunded
      ? funding.funding?.balanceUsd
      : funding.balance.balanceUsd;
    if (remaining === undefined || remaining <= 0)
      return new Response(null, { status: 402 });
    const cartesiaPrice = Math.max(
      CARTESIA_PUBLISHED_USD_PER_CREDIT,
      parseCartesiaUsdPerCredit(this.env.CARTESIA_STT_USD_PER_CREDIT),
    );
    const cartesiaSeconds =
      Math.ceil(budget.pcmBytes / 32_000) + budget.providerOpens;
    const suppliers: Array<{
      provider: string;
      cost: { maximumMicros: number } | { operation: string };
    }> = [
      {
        provider: "cartesia",
        cost: {
          maximumMicros: Math.ceil(
            (3 * cartesiaSeconds + budget.synthesisWireBytes) *
              cartesiaPrice *
              1e6,
          ),
        },
      },
      {
        provider: "agent-runtime",
        cost: { operation: "hosted-voice-session" },
      },
    ];
    if (
      isFishRealtimeTtsEnabled(this.env) &&
      isFishAudioDataGovernanceApproved(this.env)
    )
      suppliers.push({
        provider: "fish",
        cost: { maximumMicros: 15 * budget.synthesisWireBytes },
      });
    const at = Date.now();
    const meter = createDurableVoiceUsageStore(this.env, () => at);
    if (!meter) return new Response(null, { status: 503 });
    const reservedMinutes = Math.max(5 / 60, budget.pcmBytes / (32_000 * 60));
    const quota = await meter.checkAndRecord(
      scope,
      reservedMinutes,
      resolveVoiceUsageLimits(this.env),
    );
    if (!quota.allowed) return new Response(null, { status: 429 });
    let usedMinutes = 0;
    let quotaReturned: Promise<void> | undefined;
    const finishQuota = () => {
      const unused = reservedMinutes - usedMinutes;
      return (quotaReturned ??=
        unused > 0 ? meter.release(scope, unused) : Promise.resolve());
    };
    const controls = new Map<
      string,
      Awaited<ReturnType<typeof reserveControlExposure>>
    >();
    const finishPermits = () =>
      Promise.all([
        finishQuota(),
        ...[...controls.values()].map((hold) => hold.finish()),
      ]);
    try {
      for (const { provider, cost } of suppliers) {
        const credential = input.caller.credential;
        controls.set(
          provider,
          await reserveControlExposure({
            owner: user.organization_id,
            payer: user.organization_id,
            provider,
            ...cost,
            payerAvailableMicros: Math.min(
              1_000_000_000_000,
              Math.floor(remaining * 1e6),
            ),
            credential:
              credential.kind === "api_key" ? credential.credentialId : user.id,
            credentialRpm:
              provider === "cartesia" && credential.kind === "api_key"
                ? credential.rateLimit
                : undefined,
            rateClass:
              provider === "cartesia" ? "standard" : "hosted-voice:" + provider,
            accountRpm: funding.rateLimits.standardRpm,
            validUntil: standing.until,
          }),
        );
      }
      await this.state.storage.setAlarm(Math.min(expiresAt, standing.until));
    } catch {
      defer(this.inScope(finishPermits));
      return new Response(null, { status: 503 });
    }
    if (this.closed || Date.now() >= expiresAt) {
      defer(this.inScope(finishPermits));
      return new Response(null, { status: 410 });
    }
    const current = () => {
      admission.assertCurrent();
      if (
        this.closed ||
        !this.active ||
        Date.now() >= Math.min(expiresAt, admission.fundingEnd())
      )
        throw Error("Hosted voice authority expired");
    };
    const spend = (supplier: string) => {
      current();
      const permit = controls.get(supplier);
      if (!permit) throw Error("Hosted voice supplier has no capacity");
      permit.start();
    };
    const stop = () => {
      getVoiceSessionRegistry().severBySessionId(sessionId, "quota_exhausted");
      this.pendingSocket?.close(1008, "voice capacity exhausted");
      this.control?.finish();
      throw Error("Hosted voice session capacity exhausted");
    };
    beforeTurn = () => {
      if (budget.conversationRequests <= 0) return stop();
      spend("agent-runtime");
      budget.conversationRequests--;
    };
    let lastWindow = 0;
    let activated = false;
    let nextRefresh = standing.until - 30_000;
    let finalized = false;
    this.control = {
      claims,
      expiresAt,
      conversation,
      standingUntil: admission.fundingEnd,
      providerSocket: (kind) => () => {
        if (budget.providerOpens <= 0) return stop();
        spend(kind === "fish" ? "fish" : "cartesia");
        budget.providerOpens--;
        return (data) => {
          current();
          const size =
            typeof data === "string" ? 3 * data.length : data.byteLength;
          const key = kind === "ink" ? "pcmBytes" : "synthesisWireBytes";
          if (size > budget[key]) return stop();
          budget[key] -= size;
        };
      },
      defer,
      claim: (credential) => {
        if (
          this.closed ||
          this.active ||
          Date.now() >= expiresAt ||
          credential !== jti
        )
          return false;
        this.active = true;
        return true;
      },
      socket: (server) => {
        this.pendingSocket = server;
        server.addEventListener("close", () => {
          if (this.pendingSocket !== server) return;
          this.pendingSocket = undefined;
          if (this.active) this.control?.finish();
        });
      },
      usageStore: {
        checkAndRecord: async (identity, minutes) => {
          if (
            this.closed ||
            !this.active ||
            scope.organizationId !== identity.organizationId ||
            scope.userId !== identity.userId
          )
            throw Error("Hosted voice capability expired");
          const observed = await this.inScope(admission.observeStanding);
          current();
          if (
            observed.day !== quota.day ||
            !(minutes > 0) ||
            usedMinutes + minutes > reservedMinutes + Number.EPSILON
          )
            throw Error("Hosted voice quota expired");
          if (!activated) {
            for (const permit of controls.values()) permit.activate();
            activated = true;
          }
          lastWindow = minutes;
          usedMinutes += minutes;
          return quota;
        },
        release: async (identity, minutes) => {
          if (
            identity.organizationId === scope.organizationId &&
            identity.userId === scope.userId &&
            lastWindow === minutes
          ) {
            usedMinutes -= lastWindow;
            lastWindow = 0;
          }
        },
      },
      afterTurn: () => {
        if (
          this.closed ||
          Date.now() < nextRefresh ||
          admission.fundingEnd() >= expiresAt
        )
          return;
        nextRefresh = Date.now() + 30_000;
        defer(Promise.resolve().then(() => this.inScope(admission.refresh)));
      },
      finish: () => {
        if (finalized) return;
        finalized = true;
        this.closed = true;
        defer(Promise.resolve().then(() => this.inScope(finishPermits)));
      },
    };
    return new Response(null, { status: 201 });
  }

  async alarm(): Promise<void> {
    const until =
      this.control &&
      Math.min(this.control.expiresAt, this.control.standingUntil());
    if (!this.closed && this.active && until && until > Date.now()) {
      await this.state.storage.setAlarm(until);
      return;
    }
    this.closed = true;
    if (this.owner)
      getVoiceSessionRegistry().severBySessionId(
        this.owner.sessionId,
        "expired",
      );
    this.pendingSocket?.close(1000, "voice session expired");
    this.control?.finish();
    await this.state.storage.deleteAll();
  }

  async fetch(request: Request): Promise<Response> {
    return this.inScope(async () => {
      const url = new URL(request.url);
      if (url.pathname === "/issue" && request.method === "POST")
        return this.issue(await request.json<Issue>());
      if (url.pathname === "/revoke" && request.method === "POST") {
        const expected =
          await request.json<
            Pick<Owner, "jti" | "organizationId" | "userId">
          >();
        const owner =
          this.owner ?? (await this.state.storage.get<Owner>("owner"));
        if (
          !owner ||
          expected.jti !== owner.jti ||
          expected.organizationId !== owner.organizationId ||
          expected.userId !== owner.userId
        )
          return new Response(null, { status: 404 });
        this.closed = true;
        const stopped = getVoiceSessionRegistry().severBySessionId(
          owner.sessionId,
          "revoked",
        );
        this.pendingSocket?.close(1000, "revoked");
        this.control?.finish();
        return new Response(null, { status: stopped ? 200 : 204 });
      }
      if (
        request.method !== "GET" ||
        request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
      )
        return new Response(null, { status: 426 });
      const control = this.control;
      if (
        !control ||
        this.closed ||
        this.active ||
        this.pendingSocket ||
        Date.now() >= control.expiresAt ||
        url.searchParams.get("sessionId") !== control.claims.sessionId
      ) {
        const { unclaimedHostedVoiceSocket } = await import(
          "../v1/voice/session/ws/route"
        );
        return unclaimedHostedVoiceSocket(
          url.searchParams.get("sessionId") ?? "",
        );
      }
      const local = new URL("https://voice.internal/");
      local.search = url.search;
      const { hostedVoiceSocket } = await import(
        "../v1/voice/session/ws/route"
      );
      if (
        this.closed ||
        this.active ||
        this.pendingSocket ||
        Date.now() >= control.expiresAt
      )
        return new Response(null, { status: 410 });
      return hostedVoiceSocket(control).fetch(
        new Request(local, request),
        this.env,
      );
    });
  }
}
