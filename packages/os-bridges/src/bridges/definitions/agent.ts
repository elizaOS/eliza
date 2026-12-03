// spec/os/agentService/channel.md, "Story: Ask the agent only on the routes my app allows"; spec/os/agentService/channel.md, "Story: Stream a reply and stop it"; spec/os/agentService/channel.md, "Story: Receive the agent's live events for my screen"
import type { PluginListenerHandle } from "@capacitor/core";
import type { FailCode } from "../../../gen/os__agentService__channel.ts";

export type AgentFailCode = FailCode;

export type AgentFailure = "payload" | "storage" | "config" | "credential" | "agent" | "runtime";

export type AgentStatus = { available: boolean; epoch: number; requestBodyLimit: number } & (
  | { state: "unavailable" | "stopped" | "starting" | "running" }
  | { state: "failed"; failure: AgentFailure; error?: string }
);

export type AgentMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface AgentRoute {
  method: AgentMethod;
  path: string;
  body?: Record<string, unknown>;
  headers?: Readonly<Record<string, string>>;
}

export interface AgentRequest extends AgentRoute {
  id?: string;
}

export interface AgentStreamRequest extends AgentRoute {
  id: string;
}

export interface AgentResponse {
  status: number;
  data: unknown;
}

export type AgentTopic = "voice" | "view";

export interface AgentSubscription {
  id: string;
  topic: AgentTopic;
  clientId?: string;
}

export interface AgentCallId {
  id: string;
}

export interface AgentAbort {
  aborted: boolean;
}

export type AgentStreamData = { id: string; index: number } & (
  | { kind: "head"; status: number; headers: Record<string, string> }
  | { kind: "chunk"; dataBase64: string }
);

export type AgentStreamEnd = { id: string } & (
  | { kind: "end" | "error" | "aborted" }
  | { kind: "failed"; code: AgentFailCode }
);

export type AgentEvent = { id: string } & (
  | { kind: "event"; index: number; event: Record<string, unknown> }
  | { kind: "end" }
  | { kind: "failed"; code: AgentFailCode }
);

export type AgentRecoveryReview =
  | { kind: "reviewable"; reviewToken: string; retainedCount: number }
  | { kind: "unavailable" };

export type AgentRecoveryArchive =
  | { kind: "archived"; archivedCount: number }
  | { kind: "unavailable" };

export type WalletKeyFamily = "evm" | "solana";

export interface WalletPrivateKeyTarget {
  readonly family: WalletKeyFamily;
  readonly address: string;
}

export interface WalletPrivateKeyReveal {
  readonly kind: "shown" | "cancelled" | "unavailable";
}

export type WalletPrivateKeyImport =
  | { readonly kind: "added" | "alreadyHeld"; readonly family: WalletKeyFamily; readonly address: string }
  | { readonly kind: "cancelled" | "unavailable" };

/** The saved communications recap the owner reviews, as `GET /api/triggers` lists it; a revocation asks no expiry (0). */
export interface ScheduledMessagesReviewSelection {
  readonly triggerId: string;
  readonly revision: number;
  readonly conversationId: string;
  readonly decision: "authorize" | "revoke";
  readonly grantExpiresAt: number;
}

export interface ScheduledMessagesReviewOutcome {
  readonly kind: "authorized" | "revoked" | "stale" | "unavailable" | "dismissed";
}

export interface AgentEvents {
  status: AgentStatus;
  streamData: AgentStreamData;
  streamEnd: AgentStreamEnd;
  agentEvent: AgentEvent;
}

export interface ElizaAgentPlugin {
  getStatus(): Promise<AgentStatus>;
  start(): Promise<AgentStatus>;
  stop(): Promise<AgentStatus>;
  restart(): Promise<AgentStatus>;
  request(options: AgentRequest): Promise<AgentResponse>;
  requestStream(options: AgentStreamRequest): Promise<AgentCallId>;
  abort(options: AgentCallId): Promise<AgentAbort>;
  subscribeEvents(options: AgentSubscription): Promise<AgentCallId>;
  unsubscribeEvents(options: AgentCallId): Promise<AgentAbort>;
  reviewRecovery(): Promise<AgentRecoveryReview>;
  archiveRecovery(options: { reviewToken: string }): Promise<AgentRecoveryArchive>;
  revealWalletPrivateKey(options: WalletPrivateKeyTarget): Promise<WalletPrivateKeyReveal>;
  importWalletPrivateKey(options: Pick<WalletPrivateKeyTarget, "family">): Promise<WalletPrivateKeyImport>;
  reviewScheduledMessages(options: ScheduledMessagesReviewSelection): Promise<ScheduledMessagesReviewOutcome>;
  addListener<Name extends keyof AgentEvents>(
    eventName: Name,
    listener: (event: AgentEvents[Name]) => void,
  ): Promise<PluginListenerHandle>;
}
