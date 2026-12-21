/**
 * Authenticates Blooio webhook fan-in and preserves the provider's stable chat
 * and participant identities across one-to-one and group deliveries.
 */
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  blooioRecipientIsolationViolation,
  classifyBlooioEnvironment,
} from "@elizaos/cloud-services-common/blooio-environment";
import { telegramReplyWithMedia } from "@elizaos/cloud-services-common/telegram";
import {
  isImessageQuestion,
  parseImessageReaction,
} from "@elizaos/contracts/imessage-reaction";
import { z } from "zod";
import { logger } from "../logger";
import { boundedGatewayFetch } from "./bounded-fetch";
import {
  type ChatEvent,
  type PlatformAdapter,
  PlatformDeliveryError,
  type WebhookConfig,
} from "./types";

export const BLOOIO_REQUEST_TIMEOUT_MS = 30_000;
const BLOOIO_RESPONSE_MAX_BYTES = 64 * 1024;

const BLOOIO_V2_API_BASE = "https://api.blooio.com/v2/api";
const BLOOIO_V4_MESSAGES_URL = "https://api.blooio.com/v4/messages";
const BLOOIO_V4_CHATS_URL = "https://api.blooio.com/v4/chats";
// Replies have always carried at most this many attachments. Media past it
// travels as HTTPS links in the text, so none is dropped.
const BLOOIO_REPLY_ATTACHMENT_COUNT = 4;

/**
 * The single bounded transport for every Blooio API hop — sends, read
 * receipts, and typing state alike — so a hung or unbounded gateway response
 * cannot pin the adapter. A caller-provided abort signal is composed with the
 * owned deadline (whichever fires first cancels), never substituted for it,
 * and the response body is read under the same deadline and byte ceiling.
 */
export function blooioFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  timeoutMs: number = BLOOIO_REQUEST_TIMEOUT_MS,
): Promise<Response> {
  return boundedGatewayFetch(
    fetch,
    input,
    init,
    timeoutMs,
    BLOOIO_RESPONSE_MAX_BYTES,
  );
}

export class BlooioApiResponseError extends PlatformDeliveryError {
  override readonly name: string = "BlooioApiResponseError";

  constructor(
    readonly status: number,
    message: string,
  ) {
    super(
      message,
      status >= 500 ? "uncertain" : "failed",
      "DELIVERY_PROVIDER_REJECTED",
      status === 429,
      status,
    );
  }
}

export class BlooioConfigurationError extends PlatformDeliveryError {
  override readonly name: string = "BlooioConfigurationError";

  constructor(chatId: string) {
    super(
      "Missing fromNumber for Blooio legacy group reply",
      "failed",
      "BLOOIO_LEGACY_GROUP_FROM_NUMBER_MISSING",
      false,
      undefined,
      { context: { setting: "fromNumber", chatId } },
    );
  }
}

const BlooioAttachmentSchema = z.union([
  z.string(),
  z.object({ url: z.string().url(), name: z.string().nullish() }).passthrough(),
]);

const BlooioV2WebhookEventSchema = z.object({
  event: z.string().min(1),
  message_id: z.string().trim().min(1).nullish(),
  external_id: z.string().nullish(),
  internal_id: z.string().nullish(),
  sender: z.string().trim().min(1).nullish(),
  chat_id: z.string().trim().min(1).nullish(),
  channel_id: z.string().trim().min(1).nullish(),
  channel_type: z.string().trim().min(1).nullish(),
  text: z.string().nullish(),
  reply_to_message_id: z.string().trim().min(1).nullish(),
  attachments: z.array(BlooioAttachmentSchema).nullish(),
  protocol: z.string().nullish(),
  is_group: z.boolean().nullish(),
  received_at: z.number().nullish(),
  timestamp: z.number().nullish(),
});

const BlooioV4MessageSchema = z
  .object({
    id: z.string().trim().min(1).nullish(),
    message_id: z.string().trim().min(1).nullish(),
    chat_id: z.string().trim().min(1).nullish(),
    channel_id: z.string().trim().min(1).nullish(),
    channel_type: z.string().trim().min(1).nullish(),
    sender: z.string().trim().min(1).nullish(),
    recipient: z.string().nullish(),
    channel_address: z.string().nullish(),
    contact: z
      .object({ identifier: z.string().trim().min(1).nullish() })
      .nullish(),
    text: z.string().nullish(),
    reply_to_message_id: z.string().trim().min(1).nullish(),
    attachments: z.array(BlooioAttachmentSchema).nullish(),
    protocol: z.string().nullish(),
    is_group: z.boolean().nullish(),
    group: z.unknown().nullish(),
  })
  .passthrough();

const BlooioV4WebhookEnvelopeSchema = z.object({
  id: z.string().trim().min(1),
  type: z.string().min(1),
  created_at: z.number(),
  data: BlooioV4MessageSchema,
});

type BlooioWebhookEvent = z.infer<typeof BlooioV2WebhookEventSchema>;

/**
 * The deployment this gateway serves, for Blooio environment isolation
 * (#22787). An explicit ELIZA_APP_BLOOIO_ENVIRONMENT wins; Railway's injected
 * environment name is the default.
 */
export function gatewayBlooioEnvironment() {
  return classifyBlooioEnvironment(
    process.env.ELIZA_APP_BLOOIO_ENVIRONMENT ??
      process.env.RAILWAY_ENVIRONMENT_NAME,
  );
}

function normalizedIdentifier(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function parseWebhookEvent(data: unknown): BlooioWebhookEvent | null {
  const v2 = BlooioV2WebhookEventSchema.safeParse(data);
  if (v2.success) {
    const chatId = normalizedIdentifier(v2.data.chat_id);
    return {
      ...v2.data,
      sender:
        normalizedIdentifier(v2.data.sender) ??
        normalizedIdentifier(v2.data.external_id),
      chat_id: chatId,
      channel_id:
        normalizedIdentifier(v2.data.channel_id) ??
        normalizedIdentifier(v2.data.internal_id),
      is_group: v2.data.is_group ?? (chatId ? /^grp_/i.test(chatId) : null),
    };
  }

  const v4 = BlooioV4WebhookEnvelopeSchema.safeParse(data);
  if (!v4.success) return null;

  const message = v4.data.data;
  const sender = message.sender ?? message.contact?.identifier ?? null;
  const receivingNumber =
    normalizedIdentifier(message.recipient) ??
    normalizedIdentifier(message.channel_address);
  return {
    event: v4.data.type,
    message_id: message.message_id ?? message.id,
    external_id: sender,
    internal_id: receivingNumber,
    sender,
    chat_id: message.chat_id,
    // Like v2's internal_id fallback, the number that received the message is
    // the sender identity for the reply. Falling through to the configured
    // project number would answer a multi-number account from a different
    // line than the one the user wrote to.
    channel_id: normalizedIdentifier(message.channel_id) ?? receivingNumber,
    channel_type: message.channel_type,
    text: message.text,
    reply_to_message_id: message.reply_to_message_id,
    attachments: message.attachments,
    protocol: message.protocol,
    is_group: message.is_group ?? message.group != null,
    received_at: v4.data.created_at,
    timestamp: v4.data.created_at,
  };
}

function providerSentAtMs(event: BlooioWebhookEvent): number | undefined {
  const timestamp = event.received_at ?? event.timestamp;
  if (timestamp == null || !Number.isFinite(timestamp) || timestamp <= 0) {
    return undefined;
  }
  // Blooio v4 uses epoch milliseconds. Older v2 payloads have appeared with
  // epoch seconds, so normalize both before gateway latency is calculated.
  const milliseconds =
    timestamp < 100_000_000_000 ? timestamp * 1_000 : timestamp;
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}

// Runtime-local copy of the canonical allowlist in
// `@elizaos/cloud-shared/lib/services/eliza-app/blooio-media-allowlist` (this
// service must not depend on cloud-shared at runtime); the adapter parity test
// pins the two to each other.
export const ALLOWED_MEDIA_DOMAINS = [
  "blooio.com",
  "backend.blooio.com",
  "api.blooio.com",
  "media.blooio.com",
];

export function isValidMediaUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    return ALLOWED_MEDIA_DOMAINS.some(
      (d) => parsed.hostname === d || parsed.hostname.endsWith(`.${d}`),
    );
  } catch {
    return false;
  }
}

function extractMediaUrls(
  attachments?: Array<string | { url: string; name?: string | null }> | null,
): string[] {
  if (!attachments) return [];
  return attachments
    .map((a) => (typeof a === "string" ? a : a.url))
    .filter((url) => isValidMediaUrl(url));
}

/** Canonical v4 Blooio chat identifier shared between typing feedback and reply threading. */
export const BLOOIO_V4_CHAT_ID_PATTERN = /^chat_[A-Za-z0-9_-]{1,128}$/;

export function isBlooioV4ChatId(chatId: string): boolean {
  return BLOOIO_V4_CHAT_ID_PATTERN.test(chatId);
}

/** Blooio inbound IDs are opaque. Some versions use short IDs without a msg_ prefix. */
function isPrivateImessage(event: ChatEvent): boolean {
  return (
    event.platform === "blooio" &&
    event.chatType === "private" &&
    event.protocol === "imessage" &&
    !event.membershipChange &&
    isBlooioV4ChatId(event.chatId) &&
    /^[A-Za-z0-9_-]{1,128}$/.test(event.messageId)
  );
}

/** Only a verified incoming message in this chat can supply a thread target.
 * Never address an older message chosen by the sender, a model, or a reminder. */
export function isPrivateImessageQuestion(event: ChatEvent): boolean {
  if (!isPrivateImessage(event)) return false;
  if (!isImessageQuestion(event.text)) return false;
  const envelope = BlooioV4WebhookEnvelopeSchema.safeParse(event.rawPayload);
  if (!envelope.success || envelope.data.type !== "message.received")
    return false;
  const incoming = envelope.data.data;
  return (
    incoming.chat_id === event.chatId &&
    (incoming.message_id ?? incoming.id) === event.messageId &&
    (incoming.sender ?? incoming.contact?.identifier) === event.senderId &&
    incoming.protocol === "imessage" &&
    !incoming.group &&
    !incoming.is_group
  );
}

async function sendBlooioMessage(
  config: WebhookConfig,
  event: ChatEvent,
  text: string,
  mediaUrls: readonly string[] = [],
): Promise<string[]> {
  if (!config.apiKey) {
    throw new PlatformDeliveryError(
      "Missing apiKey for Blooio reply",
      "failed",
      "DELIVERY_CREDENTIALS_MISSING",
      false,
    );
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    "Content-Type": "application/json",
    // This remains stable for both webhook replies and proactive reminder
    // retries, so a lost provider response cannot double-text the user.
    "Idempotency-Key": `gw-reply-${event.messageId}`,
  };

  // Chat ids encode the provider API generation. Current `chat_*` resources
  // own their participants in v4; legacy `grp_*` resources remain on the v2
  // chat API and require the configured account sender field.
  const isV4Chat = /^chat_/i.test(event.chatId);
  const isLegacyV2Group = /^grp_/i.test(event.chatId);
  if (isLegacyV2Group) {
    if (!config.fromNumber) {
      throw new BlooioConfigurationError(event.chatId);
    }
  }
  const url = isV4Chat
    ? `${BLOOIO_V4_CHATS_URL}/${encodeURIComponent(event.chatId)}/messages`
    : isLegacyV2Group
      ? `${BLOOIO_V2_API_BASE}/chats/${encodeURIComponent(event.chatId)}/messages`
      : BLOOIO_V4_MESSAGES_URL;
  const from = event.channelId ?? config.fromNumber;
  const body: {
    text: string;
    reply_to?: string;
    typing_indicator?: boolean;
    attachments?: readonly string[];
    to?: string;
    from?: string;
    from_number?: string;
  } = { text };
  // Replies to overlapping questions can finish out of order. Anchor each
  // answer to its own inbound bubble without adding a second provider send.
  if (isPrivateImessageQuestion(event)) body.reply_to = event.messageId;
  else if (event.verifiedNetworkReplyTo) {
    body.reply_to = event.verifiedNetworkReplyTo;
    body.typing_indicator = true;
  }
  if (mediaUrls.length > 0) body.attachments = mediaUrls;
  if (isLegacyV2Group) {
    // Blooio v2 selects an explicit account sender through the JSON field;
    // X-From-Number is used by read receipts but is not a send-message header.
    body.from_number = config.fromNumber;
  } else if (!isV4Chat) {
    body.to = event.senderId;
    if (from) body.from = from;
  }

  let fetchStartedAt: number | undefined;
  let headersAt: number | undefined;
  let bufferedAt: number | undefined;
  let outcome:
    | "headers_failed"
    | "body_failed"
    | "receipt_failed"
    | "accepted" = "headers_failed";
  const timedFetch = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      fetchStartedAt = performance.now();
      const response = await fetch(...args);
      headersAt = performance.now();
      outcome = "body_failed";
      return response;
    },
    fetch,
  );
  try {
    const response = await boundedGatewayFetch(
      timedFetch,
      url,
      { method: "POST", headers, body: JSON.stringify(body) },
      BLOOIO_REQUEST_TIMEOUT_MS,
      BLOOIO_RESPONSE_MAX_BYTES,
    );
    bufferedAt = performance.now();
    outcome = "receipt_failed";
    const responseText = await response.text();
    if (!response.ok) {
      throw new BlooioApiResponseError(
        response.status,
        `Blooio rejected delivery (${response.status})`,
      );
    }
    if (!responseText) {
      throw new PlatformDeliveryError(
        "Blooio accepted delivery without a provider receipt",
        "uncertain",
        "DELIVERY_RECEIPT_INVALID",
        false,
      );
    }
    let result: unknown;
    try {
      result = JSON.parse(responseText);
    } catch {
      // error-policy:J3 accepted provider responses must still expose a durable
      // message receipt before the scheduler records the occurrence as fired.
      throw new PlatformDeliveryError(
        "Blooio accepted delivery without a valid JSON receipt",
        "uncertain",
        "DELIVERY_RECEIPT_INVALID",
        false,
      );
    }
    if (!result || typeof result !== "object") {
      throw new PlatformDeliveryError(
        "Blooio accepted delivery without a provider receipt",
        "uncertain",
        "DELIVERY_RECEIPT_INVALID",
        false,
      );
    }
    const record = result as Record<string, unknown>;
    const id =
      typeof record.id === "string"
        ? record.id
        : typeof record.message_id === "string"
          ? record.message_id
          : undefined;
    if (!id?.trim()) {
      throw new PlatformDeliveryError(
        "Blooio accepted delivery without a provider receipt",
        "uncertain",
        "DELIVERY_RECEIPT_INVALID",
        false,
      );
    }
    outcome = "accepted";
    return [id.trim()];
  } finally {
    if (fetchStartedAt !== undefined) {
      const completedAt = performance.now();
      const milliseconds = (duration: number) =>
        Math.min(60_000, Math.max(0, Math.round(duration)));
      try {
        logger.info("Blooio send timing", {
          messageId: /^[A-Za-z0-9_-]{1,64}$/.test(event.messageId)
            ? event.messageId
            : null,
          traceId:
            event.traceId &&
            /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(
              event.traceId,
            )
              ? event.traceId
              : null,
          headersMs: milliseconds((headersAt ?? completedAt) - fetchStartedAt),
          bodyMs:
            headersAt === undefined
              ? null
              : milliseconds((bufferedAt ?? completedAt) - headersAt),
          receiptMs:
            bufferedAt === undefined
              ? null
              : milliseconds(completedAt - bufferedAt),
          outcome,
        });
      } catch {
        // error-policy:J6 Optional timing must not replace a send receipt or failure.
      }
    }
  }
}

// Blooio's documented verification contract rejects deliveries older than
// 300 seconds, and their retry backoff can legitimately land near that edge.
// A tighter local window (this was 120s) silently drops valid retried
// deliveries — a lost inbound message on the exact surface new users arrive
// through. Match the provider's contract, but do not raise this above the
// gateway's 300-second dedup TTL without raising that TTL first.
const SIGNATURE_TOLERANCE_SECONDS = 300;

async function verifySignature(
  secret: string,
  signatureHeader: string,
  rawBody: string,
): Promise<boolean> {
  if (!signatureHeader || !secret) return false;

  try {
    const parts = signatureHeader.split(",").map((part) => part.trim());
    const timestampPart = parts.find((p) => p.startsWith("t="));
    const signaturePart = parts.find((p) => p.startsWith("v1="));
    if (!timestampPart || !signaturePart) return false;

    // Validate the timestamp before comparing it. `parseInt` returns NaN for a
    // malformed `t=` value, and every comparison against NaN is false — so the
    // replay-window check below would not reject, it would silently fall
    // through. `parseInt` also accepts a numeric prefix ("1234567890abc"), which
    // is not the value the sender signed.
    const rawTimestamp = timestampPart.substring(2);
    const timestamp = /^\d+$/.test(rawTimestamp)
      ? Number(rawTimestamp)
      : Number.NaN;
    if (!Number.isSafeInteger(timestamp)) return false;
    const expectedSignature = signaturePart.substring(3);

    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return false;

    const signedPayload = `${timestamp}.${rawBody}`;
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(signedPayload),
    );
    const computedSignature = Array.from(new Uint8Array(signature))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    const maxLen = Math.max(computedSignature.length, expectedSignature.length);
    const computedBuf = Buffer.alloc(maxLen);
    const expectedBuf = Buffer.alloc(maxLen);
    Buffer.from(computedSignature, "utf8").copy(computedBuf);
    Buffer.from(expectedSignature, "utf8").copy(expectedBuf);

    return (
      crypto.timingSafeEqual(computedBuf, expectedBuf) &&
      computedSignature.length === expectedSignature.length
    );
  } catch (err) {
    // error-policy:J3 an invalid signature is untrusted input, not a
    // recoverable provider result.
    logger.warn("Blooio signature verification error", {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** Cost: one bounded provider POST per accepted inbound private turn; no model call. */
async function sendBlooioReadReceipt(
  config: WebhookConfig,
  event: ChatEvent,
): Promise<void> {
  const modern = /^chat_/i.test(event.chatId);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
  };
  if (!modern && config.fromNumber)
    headers["X-From-Number"] = config.fromNumber;
  const base = modern ? BLOOIO_V4_CHATS_URL : `${BLOOIO_V2_API_BASE}/chats`;
  const response = await blooioFetch(
    `${base}/${encodeURIComponent(event.chatId)}/read`,
    { method: "POST", headers },
  );
  if (!response.ok)
    throw new BlooioApiResponseError(
      response.status,
      "Blooio read receipt was rejected",
    );
}

export const blooioAdapter: PlatformAdapter = {
  platform: "blooio",

  async verifyWebhook(
    request: Request,
    rawBody: string,
    config: WebhookConfig,
  ): Promise<boolean> {
    if (!config.blooioWebhookSecret) {
      logger.warn(
        "Blooio webhook secret not configured — signature verification skipped",
      );
      return false;
    }
    const sig = request.headers.get("x-blooio-signature") ?? "";
    return verifySignature(config.blooioWebhookSecret, sig, rawBody);
  },

  async extractEvent(rawBody: string): Promise<ChatEvent | null> {
    let data: unknown;
    try {
      data = JSON.parse(rawBody);
    } catch {
      // error-policy:J3 malformed webhook JSON is rejected explicitly.
      logger.warn("Failed to parse Blooio webhook payload");
      return null;
    }

    const event = parseWebhookEvent(data);
    if (!event) {
      logger.warn("Invalid Blooio webhook payload");
      return null;
    }

    if (event.event === "message.failed") {
      logger.error("Blooio reported a failed delivery", {
        messageId: event.message_id ?? null,
      });
    }
    if (event.event !== "message.received") return null;

    // Blooio documents message_id as the stable identifier for message
    // deliveries. internal_id is the receiving number and external_id is the
    // sender, so neither can safely deduplicate retries. A delivery without
    // message_id is malformed and must not enter a pipeline whose dedup and
    // outbound idempotency keys both depend on it.
    if (!event.message_id) {
      logger.warn("Blooio event missing stable message id; skipping", {
        sender: event.sender ?? null,
      });
      return null;
    }

    // The schema allows a nullish sender, but an event without one is
    // unroutable: chatId/senderId would be empty strings, identity-resolve
    // would run against an empty platform user id, and sendReply would POST
    // to /chats//messages. Skip it instead of forwarding garbage.
    if (!event.sender) {
      logger.warn("Blooio event missing sender; skipping", {
        messageId: event.message_id,
      });
      return null;
    }

    // A non-production gateway never processes a message addressed to a
    // production line, even if a shared account or copied subscription
    // delivers one here (#22787).
    const isolationViolation = blooioRecipientIsolationViolation({
      environment: gatewayBlooioEnvironment(),
      recipientNumber: event.internal_id ?? event.channel_id,
    });
    if (isolationViolation) {
      logger.error("Blooio event addressed to another environment; skipping", {
        messageId: event.message_id,
        violation: isolationViolation,
      });
      return null;
    }

    const text = event.text ?? "";
    // Guard on the filtered media list, not the raw attachments: an
    // attachment outside the media allowlist never reaches the turn, so
    // a text-less message with only disallowed attachments must be
    // dropped here instead of running an empty turn (mirrors Twilio).
    const mediaUrls = extractMediaUrls(event.attachments);
    if (!text && mediaUrls.length === 0) return null;

    return {
      platform: "blooio",
      messageId: event.message_id,
      chatId: event.chat_id ?? event.sender,
      chatType: event.is_group ? "group" : "private",
      channelId: event.channel_id ?? undefined,
      receivingNumber: event.internal_id ?? undefined,
      channelType: event.channel_type ?? undefined,
      protocol: event.protocol ?? undefined,
      senderId: event.sender,
      text:
        mediaUrls.length > 0 && !text
          ? `[media: ${mediaUrls.join(", ")}]`
          : text,
      replyToMessageId: event.reply_to_message_id ?? undefined,
      providerSentAtMs: providerSentAtMs(event),
      mediaUrls: mediaUrls.length > 0 ? mediaUrls : undefined,
      rawPayload: data,
    };
  },

  async sendReply(
    config: WebhookConfig,
    event: ChatEvent,
    text: string,
  ): Promise<void> {
    await sendBlooioMessage(config, event, text);
  },

  async sendReplyWithReceipt(
    config,
    event,
    text,
    _deliveryHooks,
    mediaUrls = [],
  ) {
    const providerMessageIds = await sendBlooioMessage(
      config,
      event,
      telegramReplyWithMedia(
        text,
        mediaUrls.slice(BLOOIO_REPLY_ATTACHMENT_COUNT),
      ),
      mediaUrls.slice(0, BLOOIO_REPLY_ATTACHMENT_COUNT),
    );
    if (providerMessageIds.length === 0) {
      throw new Error("Blooio accepted delivery without a message receipt");
    }
    return { providerMessageIds };
  },

  async sendReadReceipt(
    config: WebhookConfig,
    event: ChatEvent,
  ): Promise<void> {
    if (!config.apiKey) return;
    try {
      await sendBlooioReadReceipt(config, event);
    } catch (error) {
      // Receipt feedback must never fail or replay the model turn.
      logger.warn("Blooio read receipt failed", {
        messageId: event.messageId,
        error: error instanceof Error ? error.name : "UnknownError",
      });
    }
  },

  async sendAcknowledgementReaction(config, event, reaction): Promise<void> {
    const selected = parseImessageReaction(reaction);
    // Never resolve arbitrary model-provided targets or fall back to a relative
    // message index. Only current v4 private iMessages are addressable here.
    if (!selected || !config.apiKey || !isPrivateImessage(event)) return;
    const operation = `+${selected}`;
    try {
      const response = await blooioFetch(
        `${BLOOIO_V4_CHATS_URL}/${encodeURIComponent(event.chatId)}/messages/${encodeURIComponent(event.messageId)}/reactions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            "Content-Type": "application/json",
            "Idempotency-Key": `gw-ack-${event.messageId}`,
          },
          body: JSON.stringify({ reaction: operation }),
        },
        5_000,
      );
      const receipt: unknown = await response.json();
      const data =
        receipt && typeof receipt === "object" && "data" in receipt
          ? receipt.data
          : undefined;
      if (
        !response.ok ||
        !data ||
        typeof data !== "object" ||
        !("message_id" in data) ||
        data.message_id !== event.messageId ||
        !("reaction" in data) ||
        data.reaction !== operation
      ) {
        throw new Error("BLOOIO_ACKNOWLEDGEMENT_RECEIPT_UNCONFIRMED");
      }
      logger.info("Blooio acknowledgement accepted", {
        messageId: event.messageId,
      });
    } catch (error) {
      // Optional feedback must never become a failure reply or replay inference.
      // Unknown provider outcomes are deliberately not retried.
      logger.warn("Blooio acknowledgement not confirmed", {
        messageId: event.messageId,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  },

  async sendTypingIndicator(
    config: WebhookConfig,
    event: ChatEvent,
    feedback?: { markRead: boolean },
  ): Promise<void> {
    if (!config.apiKey) return;
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      };
      if (/^chat_/i.test(event.chatId)) {
        const chatBase = `${BLOOIO_V4_CHATS_URL}/${encodeURIComponent(event.chatId)}`;
        const [, typing] = await Promise.all([
          feedback?.markRead === false
            ? Promise.resolve()
            : sendBlooioReadReceipt(config, event),
          blooioFetch(`${chatBase}/typing`, {
            method: "POST",
            headers,
            body: JSON.stringify({ state: "started" }),
          }),
        ]);
        if (!typing.ok)
          throw new BlooioApiResponseError(
            typing.status,
            "Blooio typing feedback was rejected",
          );
      } else if (feedback?.markRead !== false) {
        await sendBlooioReadReceipt(config, event);
      }
    } catch (error) {
      // error-policy:J4 typing is a non-critical UX affordance; a failed
      // indicator is observable but must not fail message delivery.
      logger.warn("Blooio typing indicator failed", {
        error: error instanceof Error ? error.message : String(error),
        messageId: event.messageId,
      });
    }
  },

  async stopTypingIndicator(config, event): Promise<void> {
    if (!config.apiKey || !/^chat_/i.test(event.chatId)) return;
    try {
      const response = await blooioFetch(
        `${BLOOIO_V4_CHATS_URL}/${encodeURIComponent(event.chatId)}/typing`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${config.apiKey}` },
        },
      );
      if (!response.ok) {
        throw new BlooioApiResponseError(
          response.status,
          "Blooio stop-typing request was rejected",
        );
      }
    } catch (error) {
      // error-policy:J4 typing cleanup is presentation-only and cannot change
      // the already-resolved model or egress result.
      logger.warn("Blooio stop typing failed", {
        error: error instanceof Error ? error.message : String(error),
        messageId: event.messageId,
      });
    }
  },
};
