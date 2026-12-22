/**
 * Carrier keyword handling (STOP / START / HELP), the consent ledger, and the
 * Twilio reply idempotency fence for The Network's `network` project.
 *
 * The Network project and explicitly admitted Shared phone senders use this
 * ledger. Other Shared traffic keeps its existing behavior.
 *
 * Rules (ported from the Network messaging prototype, CTIA conventions):
 *  - Exact keyword match after normalization ("stop", "STOP!", " Stop. "),
 *    so ordinary conversation ("stop by later") is never read as an opt-out.
 *  - Opt-out takes effect before the confirmation is sent; every later send to
 *    that address (inbound replies and /internal/deliver) is refused, so STOP
 *    halts sends within one message: the confirmation is the last one.
 *  - "YES" is deliberately not an opt-in keyword.
 *  - HELP is answered even for an opted-out address.
 *  - Nothing is ever posted into a group; a keyword there only updates the
 *    sender's ledger entry.
 */

import type { DeliveryReceiptStore } from "@elizaos/cloud-services-common/delivery-receipts";
import {
  CONSENT_HISTORY_LIMIT,
  cloudflareNetworkConsentLedger,
  consentAddress,
  type NetworkConsentEntry,
  type NetworkConsentLedger,
  parseConsentEntry,
} from "@elizaos/cloud-services-common/network-consent";

export {
  consentAddress,
  type NetworkConsentEntry,
  type NetworkConsentLedger,
} from "@elizaos/cloud-services-common/network-consent";

import type { ChatEvent } from "./adapters/types";
import type { GatewayRedis } from "./redis";

export const NETWORK_PROJECT = "network";

export function isNetworkProject(project: string | undefined | null): boolean {
  return project?.trim().toLowerCase() === NETWORK_PROJECT;
}

/**
 * Staged rollout: NETWORK_TAKEOVER_ALLOWLIST (comma-separated E.164 numbers, or
 * explicit "*" to open the route to all valid E.164 senders). When set to a
 * list, only those senders take the service path; everyone else keeps the
 * legacy path. Unset = every sender on the dedicated `network` project (still
 * fails closed as `empty_allowlist` on the shared `eliza-app` project).
 */
const E164_SENDER = /^\+[1-9]\d{6,14}$/u;

export function takeoverAppliesTo(
  sender: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.NETWORK_TAKEOVER_ALLOWLIST?.trim();
  if (!raw) return true;
  if (raw === "*") return E164_SENDER.test(sender.trim());
  const allowed = new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return allowed.has(sender.trim());
}

type NetworkEvent = Pick<
  ChatEvent,
  "platform" | "senderId" | "chatType" | "membershipChange"
>;

/** Use the actual routing decision for diagnostics. These labels contain no
 * sender, message text, connector credentials or configured values. */
export function networkTakeoverDecision(
  project: string,
  event: NetworkEvent,
  explicitAgentId?: string,
  env: Record<string, string | undefined> = process.env,
) {
  if (env.NETWORK_TAKEOVER !== "1") return "disabled";
  if (
    explicitAgentId ||
    event.membershipChange ||
    (event.platform !== "blooio" && event.platform !== "twilio") ||
    event.chatType === "group" ||
    event.chatType === "supergroup"
  )
    return "outside_scope";
  if (!isNetworkProject(project)) {
    const sharedProject = env.NETWORK_SHARED_PROJECT?.trim();
    const canonicalProject =
      env.ELIZA_APP_WEBHOOK_PROJECT?.trim() || "eliza-app";
    if (
      !sharedProject ||
      sharedProject !== canonicalProject ||
      project !== sharedProject
    )
      return "project_mismatch";
    if (!env.NETWORK_TAKEOVER_ALLOWLIST?.trim()) return "empty_allowlist";
  }
  return takeoverAppliesTo(event.senderId, env)
    ? "selected"
    : "sender_not_selected";
}

/** Shared takeover is opt-in for one existing project and a non-empty owned sender allowlist. */
export function networkTakeoverAppliesTo(
  ...args: Parameters<typeof networkTakeoverDecision>
): boolean {
  return networkTakeoverDecision(...args) === "selected";
}

export const STOP_WORDS = [
  "STOP",
  "STOPALL",
  "STOP ALL",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT",
  "REVOKE",
  "OPTOUT",
  "OPT OUT",
  // Polite English stop variants
  "STOP PLEASE",
  "PLEASE STOP",
  // Spanish whole-message opt-outs (accents folded by normalizeKeyword)
  "PARA",
  "PARAR",
  "ALTO",
  "BASTA",
  "BAJA",
  "CANCELAR",
  "DETENER",
  "NO MAS",
  "NO MAS MENSAJES",
];
const COURTESY_STOP_EN_HEADS = [
  "STOP",
  "STOPALL",
  "STOP ALL",
  "UNSUBSCRIBE",
  "QUIT",
  "REVOKE",
  "OPTOUT",
  "OPT OUT",
];
const COURTESY_STOP_EN_TAILS = [
  "PLEASE",
  "PLS",
  "PLZ",
  "NOW",
  "OK",
  "OKAY",
  "JUST",
  "ALREADY",
  "THANKS",
  "THANK YOU",
  "THX",
  "TY",
  "RN",
  "ASAP",
  "RIGHT NOW",
  "IMMEDIATELY",
];
const COURTESY_STOP_ES_HEADS = [
  "PARA",
  "PARAR",
  "ALTO",
  "BASTA",
  "BAJA",
  "CANCELAR",
  "DETENER",
  "NO MAS",
  "NO MAS MENSAJES",
];
const COURTESY_STOP_ES_TAILS = [
  "YA",
  "POR FAVOR",
  "PORFAVOR",
  "PLEASE",
  "PLS",
  "GRACIAS",
  "AHORA",
  "AHORA MISMO",
  "DE UNA VEZ",
];
function buildCourtesyStopPattern(
  heads: readonly string[],
  tails: readonly string[],
): RegExp {
  const head = `(?:${heads.join("|")})`;
  const tail = `(?:${tails.join("|")})`;
  return new RegExp(
    `^(?:${tail} )*${head}(?:(?: ${tail})* ${head})*(?: ${tail})*$`,
  );
}
const POLITE_STOP_EN_PATTERN = buildCourtesyStopPattern(
  COURTESY_STOP_EN_HEADS,
  COURTESY_STOP_EN_TAILS,
);
const POLITE_STOP_ES_PATTERN = buildCourtesyStopPattern(
  COURTESY_STOP_ES_HEADS,
  COURTESY_STOP_ES_TAILS,
);
export const START_WORDS = ["START", "UNSTOP", "SUBSCRIBE", "RESUME"];
export const HELP_WORDS = ["HELP", "INFO"];

export type NetworkKeywordAction = "opt_out" | "opt_in" | "help";

export const NETWORK_KEYWORD_COPY = {
  optOut:
    "You're unsubscribed from The Network and won't get more messages here. Reply START to resume.",
  optIn:
    "You're back on The Network. Reply STOP anytime to opt out, HELP for help.",
  help: "The Network: invite-only messages about people, plans, and events you asked for. Message frequency varies. Msg & data rates may apply. Reply STOP to opt out. Help: help@ntwrk.party",
} as const;

export function normalizeKeyword(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^\p{L}\p{N} ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

export function detectNetworkKeyword(
  text: string | undefined,
): NetworkKeywordAction | null {
  const keyword = normalizeKeyword(text ?? "");
  if (!keyword) return null;
  if (
    STOP_WORDS.includes(keyword) ||
    POLITE_STOP_EN_PATTERN.test(keyword) ||
    POLITE_STOP_ES_PATTERN.test(keyword)
  )
    return "opt_out";
  if (START_WORDS.includes(keyword)) return "opt_in";
  if (HELP_WORDS.includes(keyword)) return "help";
  return null;
}

/**
 * Selected consent ledger (Redis by default). Current state has no TTL (consent must not
 * silently expire); the history list keeps the latest entries per address.
 * Postgres `network.consent_ledger` (migration 0474) is the durable audit copy.
 */
export function redisNetworkConsentLedger(
  redis: GatewayRedis,
): NetworkConsentLedger {
  const backend = process.env.CLOUD_NETWORK_CONSENT_BACKEND ?? "redis";
  if (backend === "cloudflare")
    return cloudflareNetworkConsentLedger(process.env);
  if (backend !== "redis")
    throw new Error("Invalid CLOUD_NETWORK_CONSENT_BACKEND");
  const currentKey = (
    project: string,
    address: string,
    app?: NetworkConsentEntry["app"],
  ) =>
    `network-consent:${project}${app ? `:app:${app}` : ""}:${consentAddress(address)}`;
  const historyKey = (project: string, address: string) =>
    `network-consent-log:${project}:${consentAddress(address)}`;
  return {
    async current(project, address, app) {
      const value = await redis.get<unknown>(currentKey(project, address, app));
      const entry = parseConsentEntry(value);
      if (value !== null && value !== undefined && !entry)
        throw new Error("Consent projection is unreadable");
      return entry;
    },
    async record(entry) {
      if (!Number.isFinite(Date.parse(entry.at)))
        throw new Error("Invalid consent timestamp");
      const normalized = {
        ...entry,
        at: new Date(entry.at).toISOString(),
        address: consentAddress(entry.address),
      };
      const serialized = JSON.stringify(normalized);
      // State first: once this write lands every later send is refused, even
      // if the audit append below fails.
      if (!redis.eval)
        throw new Error("Atomic consent projection is unavailable");
      const changed = await redis.eval(
        `
        local value = redis.call('GET', KEYS[1])
        if value then
          local oldAt = string.match(value, '"at"%s*:%s*"([^"]+)"')
          local oldState = string.match(value, '"state"%s*:%s*"([^"]+)"')
          if not oldAt or (oldState ~= 'opted_in' and oldState ~= 'opted_out') then return -1 end
          if oldAt > ARGV[2] then return 0 end
          if oldAt == ARGV[2] and (oldState == ARGV[3] or oldState == 'opted_out') then return 0 end
        end
        redis.call('SET', KEYS[1], ARGV[1])
        return 1
      `,
        [currentKey(entry.project, entry.address, entry.app)],
        [serialized, normalized.at, normalized.state],
      );
      if (Number(changed) < 0)
        throw new Error("Consent projection is unreadable");
      if (Number(changed) !== 1) return;
      await redis.lpush(historyKey(entry.project, entry.address), serialized);
      await redis.ltrim(
        historyKey(entry.project, entry.address),
        0,
        CONSENT_HISTORY_LIMIT - 1,
      );
    },
  };
}

export async function isNetworkAddressOptedOut(
  ledger: NetworkConsentLedger,
  project: string,
  address: string,
  app?: NetworkConsentEntry["app"],
): Promise<boolean> {
  const global = await ledger.current(project, address);
  const scoped = app ? await ledger.current(project, address, app) : null;
  const current =
    scoped && (!global || Date.parse(scoped.at) > Date.parse(global.at))
      ? scoped
      : global;
  return current?.state === "opted_out";
}

export type NetworkInboundCompliance =
  /** Send this canned text instead of running a turn. */
  | { kind: "reply"; action: NetworkKeywordAction; text: string }
  /** Run no turn and send nothing. */
  | {
      kind: "suppress";
      reason: "opted_out" | "group_keyword";
      action?: NetworkKeywordAction;
    }
  /** Not a keyword and not opted out: continue to the agent. */
  | { kind: "continue" };

/**
 * Apply carrier keywords before any agent work. Non-network projects always
 * get `continue` without a ledger read.
 */
export async function handleNetworkInboundCompliance(
  ledger: NetworkConsentLedger,
  project: string,
  event: ChatEvent,
  now: () => Date = () => new Date(),
): Promise<NetworkInboundCompliance> {
  if (
    (!isNetworkProject(project) && !networkTakeoverAppliesTo(project, event)) ||
    event.membershipChange
  ) {
    return { kind: "continue" };
  }
  const isGroup = event.chatType === "group" || event.chatType === "supergroup";
  const action = detectNetworkKeyword(event.text);
  if (action === "opt_out" || action === "opt_in") {
    await ledger.record({
      project,
      channel: event.platform,
      address: event.senderId,
      state: action === "opt_out" ? "opted_out" : "opted_in",
      source: `keyword:${normalizeKeyword(event.text)}`,
      providerMessageId: event.messageId,
      at: now().toISOString(),
    });
    if (isGroup) return { kind: "suppress", reason: "group_keyword", action };
    return {
      kind: "reply",
      action,
      text:
        action === "opt_out"
          ? NETWORK_KEYWORD_COPY.optOut
          : NETWORK_KEYWORD_COPY.optIn,
    };
  }
  if (action === "help") {
    return isGroup
      ? { kind: "suppress", reason: "group_keyword", action }
      : { kind: "reply", action, text: NETWORK_KEYWORD_COPY.help };
  }
  if (await isNetworkAddressOptedOut(ledger, project, event.senderId)) {
    return { kind: "suppress", reason: "opted_out" };
  }
  return { kind: "continue" };
}

const REPLY_FENCE_TTL_SECONDS = 14 * 24 * 60 * 60;

/**
 * Twilio has no provider-side idempotency key, so a reopened webhook could
 * send the same reply twice. This is the `/internal/deliver` tombstone pattern
 * applied to inbound replies: claim `reply:twilio:<project>:<messageId>` with
 * SET NX as `indeterminate` before egress, replace it with `complete` after a
 * provider receipt, and release it only on an explicit provider rejection.
 */
export async function sendWithTwilioReplyFence(
  receipts: Pick<DeliveryReceiptStore, "set" | "del">,
  project: string,
  messageId: string,
  send: () => Promise<string[] | false>,
  isExplicitRejection: (error: unknown) => boolean,
): Promise<"sent" | "replayed" | "suppressed"> {
  const key = `reply:twilio:${project}:${messageId}`;
  const claimed = await receipts.set(key, "indeterminate", {
    nx: true,
    ex: REPLY_FENCE_TTL_SECONDS,
  });
  if (claimed === null) return "replayed";
  try {
    const providerMessageIds = await send();
    if (providerMessageIds === false) {
      await receipts.set(key, "suppressed", { ex: REPLY_FENCE_TTL_SECONDS });
      return "suppressed";
    }
    await receipts.set(
      key,
      JSON.stringify({ state: "complete", providerMessageIds }),
      { ex: REPLY_FENCE_TTL_SECONDS },
    );
    return "sent";
  } catch (error) {
    if (isExplicitRejection(error)) {
      try {
        await receipts.del(key);
      } catch {
        // error-policy:J6 the tombstone outlives a lost release; the provider
        // rejection below remains the primary outcome.
      }
    }
    throw error;
  }
}
