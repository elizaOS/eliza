/**
 * Shared Google credential lookup and privacy-preserving signal extraction for
 * Network internal routes (`/api/internal/network/profile-review-source` and
 * `/api/internal/network/calendar-scheduling`).
 *
 * Security & privacy invariants:
 * - Reads only active OWNER-role Google credentials in `platform_credentials`
 *   bound to an active verified-phone Cloud user and active organization.
 * - Never returns raw email bodies, raw email subjects, raw calendar event
 *   titles, contact details, URLs, or sensitive medical/political/religious terms.
 */

import { dbRead } from "@elizaos/cloud-shared/db/client";
import { organizations } from "@elizaos/cloud-shared/db/schemas/organizations";
import { platformCredentials } from "@elizaos/cloud-shared/db/schemas/platform-credentials";
import { users } from "@elizaos/cloud-shared/db/schemas/users";
import type {
  ManagedGoogleCalendarEvent,
  ManagedGoogleFreeBusyInterval,
  ManagedGoogleGmailMessage,
} from "@elizaos/cloud-shared/lib/services/agent-google-connector";
import { getProvider } from "@elizaos/cloud-shared/lib/services/oauth/provider-registry";
import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";

export const NETWORK_GOOGLE_MAX_BODY_BYTES = 16 * 1024;
export const NETWORK_COLLECTION_MAX_WINDOW_MS = 31 * 86_400_000;
export const NETWORK_COLLECTION_RETENTION_MS = 86_400_000;

export const GMAIL_READ_SCOPES = new Set([
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.metadata",
  "https://www.googleapis.com/auth/gmail.modify",
]);

export const CALENDAR_FREE_BUSY_SCOPES = new Set([
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar",
]);

export const CALENDAR_FEED_SCOPES = new Set([
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar",
]);

export interface NetworkGoogleOwnerUser {
  userId: string;
  organizationId: string;
  phoneNumber: string;
}

export interface NetworkGoogleOwnerCredential {
  connectionId: string;
  userId: string;
  organizationId: string;
  phoneNumber: string;
  scopes: string[];
  linkedAt: Date;
  tokenExpiresAt: Date | null;
}

export const NETWORK_GOOGLE_CONNECT_READ_SCOPES = new Set<string>([
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.freebusy",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.metadata",
]);

export type NetworkGoogleConnectCapability =
  | "google.basic_identity"
  | "google.calendar.read"
  | "google.gmail.triage";

const NETWORK_GOOGLE_ALLOWED_HOSTS = [
  "ntwrk.party",
  "friends.help",
  "slop.date",
  "peon.biz",
  "eliza.app",
];

const NETWORK_GOOGLE_STAGING_ORIGINS = new Set([
  "https://ntwrk-party-staging.pages.dev",
  "https://friends-help-staging.pages.dev",
  "https://slop-date-staging.pages.dev",
  "https://peon-biz-staging.pages.dev",
]);

const NETWORK_NON_PROD_ENVIRONMENTS = new Set([
  "staging",
  "development",
  "test",
]);

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]";
}

export function isAllowedNetworkGoogleRedirectUrl(
  redirectUrl: string,
  env: Record<string, unknown> = {},
): boolean {
  const trimmed = redirectUrl.trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHARS.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith("/")) {
    return !trimmed.startsWith("//") && !trimmed.includes("\\");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return false;
  }
  const allowDevLoopback =
    env.NODE_ENV !== "production" &&
    parsed.protocol === "http:" &&
    isLoopbackHost(parsed.hostname);
  if (parsed.protocol !== "https:" && !allowDevLoopback) {
    return false;
  }
  if (allowDevLoopback) return true;
  const host = parsed.hostname.toLowerCase();
  if (
    NETWORK_GOOGLE_ALLOWED_HOSTS.some(
      (allowed) => host === allowed || host.endsWith(`.${allowed}`),
    )
  ) {
    return true;
  }
  const normalizedEnv =
    typeof env.ENVIRONMENT === "string"
      ? env.ENVIRONMENT.trim().toLowerCase()
      : undefined;
  if (
    normalizedEnv !== undefined &&
    NETWORK_NON_PROD_ENVIRONMENTS.has(normalizedEnv) &&
    !parsed.port &&
    parsed.pathname === "/connect" &&
    NETWORK_GOOGLE_STAGING_ORIGINS.has(parsed.origin)
  ) {
    return true;
  }
  const extraOrigins = new Set<string>();
  const rawNetworkUrl = env.NETWORK_SERVICE_URL;
  if (typeof rawNetworkUrl === "string" && rawNetworkUrl.trim()) {
    try {
      extraOrigins.add(new URL(rawNetworkUrl.trim()).origin);
    } catch {
      // ignore invalid env URL
    }
  }
  const rawReturnUrls = env.APP_OAUTH_RETURN_URLS;
  if (typeof rawReturnUrls === "string" && rawReturnUrls.trim()) {
    for (const candidate of rawReturnUrls.split(",")) {
      const part = candidate.trim();
      if (!part) continue;
      try {
        extraOrigins.add(new URL(part).origin);
      } catch {
        // ignore invalid env URL
      }
    }
  }
  return extraOrigins.has(parsed.origin);
}

export function resolveNetworkGoogleConnectScopes(args: {
  capabilities?: readonly NetworkGoogleConnectCapability[];
  scopes?: readonly string[];
  syncMode?: "manual_once" | "continuous_proposals" | "scheduling_freebusy";
}): string[] | null {
  const provider = getProvider("google");
  const providerAllowed = new Set<string>(
    provider?.allowedScopes ?? provider?.defaultScopes ?? [],
  );
  const effectiveAllowed = new Set<string>();
  for (const scope of NETWORK_GOOGLE_CONNECT_READ_SCOPES) {
    if (providerAllowed.has(scope)) {
      effectiveAllowed.add(scope);
    }
  }

  if (args.scopes && args.scopes.length > 0) {
    const out = new Set<string>([
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
    ]);
    for (const raw of args.scopes) {
      if (typeof raw !== "string") return null;
      const scope = raw.trim();
      if (!scope || !effectiveAllowed.has(scope)) {
        return null;
      }
      out.add(scope);
    }
    return [...out];
  }

  const out = new Set<string>([
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
  ]);
  const caps =
    args.capabilities && args.capabilities.length > 0
      ? args.capabilities
      : args.syncMode === "scheduling_freebusy"
        ? (["google.calendar.read"] as const)
        : (["google.calendar.read", "google.gmail.triage"] as const);

  for (const cap of caps) {
    if (cap === "google.calendar.read") {
      if (
        effectiveAllowed.has(
          "https://www.googleapis.com/auth/calendar.readonly",
        )
      ) {
        out.add("https://www.googleapis.com/auth/calendar.readonly");
      }
    } else if (cap === "google.gmail.triage") {
      if (
        effectiveAllowed.has("https://www.googleapis.com/auth/gmail.readonly")
      ) {
        out.add("https://www.googleapis.com/auth/gmail.readonly");
      }
    } else if (cap !== "google.basic_identity") {
      return null;
    }
  }
  return [...out];
}

export type NetworkProfileSuggestionSource = "gmail" | "google_calendar";
export type NetworkProfileSuggestionKind =
  | "interest"
  | "goal"
  | "availability_pattern";

export interface NetworkSourceSuggestion {
  connectionId: string;
  source: NetworkProfileSuggestionSource;
  observedAt: number;
  kind: NetworkProfileSuggestionKind;
  value: string;
  tags: string[];
  confidence: number;
  scope: "agent_private" | "matchable";
}

const E164_PATTERN = /^\+[1-9]\d{6,14}$/u;
const CONTROL_CHARS = /\p{Cc}/u;
const CONTACT_OR_URL =
  /(?:https?:\/\/|\b[^\s@]+@[^\s@]+\.[^\s@]+|\+?\d[\d ().-]{7,}\d)/u;
const TAG_PATTERN = /^[a-z][a-z0-9_:-]{0,79}$/u;

// Privacy guardrail matching Network's sensitive-term rejection boundary.
const SENSITIVE_TERMS = new Set([
  "cancer",
  "hiv",
  "aids",
  "diabetes",
  "depression",
  "anxiety",
  "therapy",
  "therapist",
  "psychiatrist",
  "pregnant",
  "pregnancy",
  "abortion",
  "prescription",
  "medication",
  "diagnosis",
  "hospital",
  "clinic",
  "medical",
  "health",
  "democrat",
  "republican",
  "christian",
  "muslim",
  "jewish",
  "hindu",
  "buddhist",
  "catholic",
  "lesbian",
  "gay",
  "bisexual",
  "transgender",
  "queer",
  "ssn",
  "passport",
]);

export function hasGmailReadScope(scopes: readonly string[]): boolean {
  return scopes.some((scope) => GMAIL_READ_SCOPES.has(scope));
}

export function hasCalendarFreeBusyScope(scopes: readonly string[]): boolean {
  return scopes.some((scope) => CALENDAR_FREE_BUSY_SCOPES.has(scope));
}

export function hasCalendarFeedScope(scopes: readonly string[]): boolean {
  return scopes.some((scope) => CALENDAR_FEED_SCOPES.has(scope));
}

export function hasScopeForProfileSource(
  scopes: readonly string[],
  source: NetworkProfileSuggestionSource,
): boolean {
  return source === "gmail"
    ? hasGmailReadScope(scopes)
    : hasCalendarFreeBusyScope(scopes);
}

const encoder = new TextEncoder();

export async function sha256Hex(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(raw));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function readBoundedBody(
  request: Request,
  maxBytes = NETWORK_GOOGLE_MAX_BODY_BYTES,
): Promise<string | "too_large" | "invalid_utf8"> {
  const contentLength = request.headers.get("content-length");
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return "too_large";
    }
  }
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return "too_large";
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    return "invalid_utf8";
  }
}

export async function listActiveGoogleOwnerCredentials(
  filter: {
    connectionId?: string;
    userId?: string;
    organizationId?: string;
    phoneNumber?: string;
    limit?: number;
  } = {},
): Promise<NetworkGoogleOwnerCredential[]> {
  const conditions = [
    eq(platformCredentials.platform, "google"),
    eq(platformCredentials.status, "active"),
    isNull(platformCredentials.deleted_at),
    sql`upper(COALESCE(${platformCredentials.source_context}->>'connectionRole', ${platformCredentials.source_context}->>'agentGoogleSide', 'OWNER')) = 'OWNER'`,
    eq(users.is_active, true),
    eq(users.phone_verified, true),
    isNull(users.deleted_at),
    eq(users.account_lifecycle_state, "active"),
    isNull(users.account_deletion_request_id),
    isNull(users.auth_fenced_at),
    or(isNull(users.expires_at), gt(users.expires_at, new Date())),
    eq(organizations.is_active, true),
    eq(organizations.account_lifecycle_state, "active"),
    isNull(organizations.account_deletion_request_id),
  ];

  if (filter.connectionId) {
    conditions.push(eq(platformCredentials.id, filter.connectionId));
  }
  if (filter.userId) {
    conditions.push(eq(users.id, filter.userId));
  }
  if (filter.organizationId) {
    conditions.push(eq(organizations.id, filter.organizationId));
  }
  if (filter.phoneNumber) {
    conditions.push(eq(users.phone_number, filter.phoneNumber));
  }

  const rows = await dbRead
    .select({
      connectionId: platformCredentials.id,
      userId: users.id,
      organizationId: organizations.id,
      phoneNumber: users.phone_number,
      scopes: platformCredentials.scopes,
      linkedAt: platformCredentials.linked_at,
      createdAt: platformCredentials.created_at,
      tokenExpiresAt: platformCredentials.token_expires_at,
    })
    .from(platformCredentials)
    .innerJoin(users, eq(users.id, platformCredentials.user_id))
    .innerJoin(
      organizations,
      and(
        eq(organizations.id, users.organization_id),
        eq(organizations.id, platformCredentials.organization_id),
      ),
    )
    .where(and(...conditions))
    .orderBy(
      desc(platformCredentials.last_used_at),
      desc(platformCredentials.linked_at),
      desc(platformCredentials.created_at),
    )
    .limit(filter.limit ?? 25);

  const results: NetworkGoogleOwnerCredential[] = [];
  for (const row of rows) {
    if (!row.phoneNumber || !E164_PATTERN.test(row.phoneNumber)) continue;
    const scopes = Array.isArray(row.scopes)
      ? row.scopes.filter((s): s is string => typeof s === "string")
      : [];
    results.push({
      connectionId: row.connectionId,
      userId: row.userId,
      organizationId: row.organizationId,
      phoneNumber: row.phoneNumber,
      scopes,
      linkedAt: row.linkedAt ?? row.createdAt,
      tokenExpiresAt: row.tokenExpiresAt ?? null,
    });
  }
  return results;
}

export async function resolveActiveNetworkGoogleOwner(filter: {
  phoneNumber?: string;
  userId?: string;
  organizationId?: string;
}): Promise<NetworkGoogleOwnerUser | null> {
  const hasPhone =
    typeof filter.phoneNumber === "string" &&
    E164_PATTERN.test(filter.phoneNumber);
  const hasUserOrg =
    typeof filter.userId === "string" &&
    filter.userId.length > 0 &&
    typeof filter.organizationId === "string" &&
    filter.organizationId.length > 0;
  if (!hasPhone && !hasUserOrg) return null;

  const conditions = [
    eq(users.is_active, true),
    eq(users.phone_verified, true),
    isNull(users.deleted_at),
    eq(users.account_lifecycle_state, "active"),
    isNull(users.account_deletion_request_id),
    isNull(users.auth_fenced_at),
    or(isNull(users.expires_at), gt(users.expires_at, new Date())),
    eq(organizations.is_active, true),
    eq(organizations.account_lifecycle_state, "active"),
    isNull(organizations.account_deletion_request_id),
  ];

  if (filter.phoneNumber) {
    conditions.push(eq(users.phone_number, filter.phoneNumber));
  }
  if (filter.userId) {
    conditions.push(eq(users.id, filter.userId));
  }
  if (filter.organizationId) {
    conditions.push(eq(organizations.id, filter.organizationId));
  }

  const rows = await dbRead
    .select({
      userId: users.id,
      organizationId: organizations.id,
      phoneNumber: users.phone_number,
    })
    .from(users)
    .innerJoin(organizations, eq(organizations.id, users.organization_id))
    .where(and(...conditions))
    .limit(1);

  const row = rows[0];
  if (!row?.phoneNumber || !E164_PATTERN.test(row.phoneNumber)) {
    return null;
  }
  return {
    userId: row.userId,
    organizationId: row.organizationId,
    phoneNumber: row.phoneNumber,
  };
}

export async function findActiveGoogleOwnerCredentialById(
  connectionId: string,
): Promise<NetworkGoogleOwnerCredential | null> {
  const rows = await listActiveGoogleOwnerCredentials({
    connectionId,
    limit: 1,
  });
  return rows[0] ?? null;
}

function containsSensitiveTerm(text: string): boolean {
  const words = text
    .normalize("NFKC")
    .toLowerCase()
    .match(/\p{L}+/gu);
  return (words ?? []).some((word) => SENSITIVE_TERMS.has(word));
}

export function isValidNetworkSuggestionValue(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length >= 2 &&
    value.length <= 400 &&
    !CONTROL_CHARS.test(value) &&
    !CONTACT_OR_URL.test(value) &&
    !containsSensitiveTerm(value)
  );
}

export interface NetworkGmailScanQuerySpec {
  label: "rsvp_bookings_clubs" | "travel_mobility" | "important_sent";
  query: string;
  maxResults: number;
}

const PROMO_EXCLUDE_FILTER = "-category:promotions -category:spam -in:trash";

/**
 * Builds 3 bounded, promotion-free Gmail search queries targeting high-signal
 * lifestyle/RSVP, travel/mobility, and important/sent personal context.
 */
export function buildNetworkGmailScanQueries(
  afterEpochS: number,
  beforeEpochS: number,
): NetworkGmailScanQuerySpec[] {
  const windowClause = `after:${afterEpochS} before:${beforeEpochS} ${PROMO_EXCLUDE_FILTER}`;
  return [
    {
      label: "rsvp_bookings_clubs",
      query: `${windowClause} (luma OR lu.ma OR partiful OR eventbrite OR resy OR opentable OR tock OR classpass OR mindbody OR strava OR meetup OR substack OR dice.fm OR ticketmaster OR rsvp OR "your ticket" OR "reservation confirmed")`,
      maxResults: 25,
    },
    {
      label: "travel_mobility",
      query: `${windowClause} (flight OR airline OR "boarding pass" OR itinerary OR hotel OR airbnb OR amtrak OR eurostar OR "check-in" OR "trip confirmation")`,
      maxResults: 20,
    },
    {
      label: "important_sent",
      query: `${windowClause} (is:important OR in:sent)`,
      maxResults: 25,
    },
  ];
}

const EXCLUDED_GMAIL_LABELS = new Set(["CATEGORY_PROMOTIONS", "SPAM", "TRASH"]);

export function dedupeGmailMessages(
  batches: readonly (readonly ManagedGoogleGmailMessage[])[],
  maxMessages = 60,
): ManagedGoogleGmailMessage[] {
  const seen = new Set<string>();
  const out: ManagedGoogleGmailMessage[] = [];
  for (const batch of batches) {
    for (const msg of batch) {
      if (!msg.externalId || seen.has(msg.externalId)) continue;
      if (msg.labels?.some((label) => EXCLUDED_GMAIL_LABELS.has(label))) {
        continue;
      }
      seen.add(msg.externalId);
      out.push(msg);
      if (out.length >= maxMessages) return out;
    }
  }
  return out;
}

interface SignalRule {
  id: string;
  kind: "interest" | "goal";
  tag: string;
  pattern: RegExp;
  value: string;
  routineValue?: string;
}

// Abstract, non-sensitive activity/hobby/lifestyle/travel/career themes only.
// Raw subjects, snippets, sender names, and event titles are NEVER copied into
// suggestion values.
export const NETWORK_PROFILE_SIGNAL_RULES: readonly SignalRule[] = [
  // ---- Outdoors & Sports (12) ----
  {
    id: "climbing",
    kind: "interest",
    tag: "climbing",
    pattern:
      /\b(?:boulder(?:ing)?|rock climbing|climbing gym|belay|vital climbing|movement gym|brooklyn boulders|touchstone climbing)\b/i,
    value: "Enjoys indoor or outdoor climbing",
    routineValue: "Has a recurring weekly climbing routine",
  },
  {
    id: "running",
    kind: "interest",
    tag: "running",
    pattern:
      /\b(?:run club|half marathon|marathon|5k|10k|strava|trail run(?:ning)?|track workout|running club)\b/i,
    value: "Enjoys running and run clubs",
    routineValue: "Has a recurring weekly running routine",
  },
  {
    id: "cycling",
    kind: "interest",
    tag: "cycling",
    pattern:
      /\b(?:cycling|bike ride|peloton|gravel ride|bikepacking|rapha|spin class|soulcycle)\b/i,
    value: "Enjoys cycling and group rides",
    routineValue: "Has a recurring weekly cycling routine",
  },
  {
    id: "hiking",
    kind: "interest",
    tag: "hiking",
    pattern:
      /\b(?:hiking|trailhead|alltrails|backpacking|national park|day hike)\b/i,
    value: "Enjoys hiking and outdoor trails",
    routineValue: "Goes hiking regularly",
  },
  {
    id: "tennis",
    kind: "interest",
    tag: "tennis",
    pattern:
      /\b(?:tennis|pickleball|padel|court reservation|squash|badminton)\b/i,
    value: "Plays racket sports like tennis, pickleball, or padel",
    routineValue: "Plays racket sports on a recurring weekly schedule",
  },
  {
    id: "swimming",
    kind: "interest",
    tag: "swimming",
    pattern:
      /\b(?:lap swim|swim club|triathlon|masters swim|open water swim)\b/i,
    value: "Enjoys swimming and endurance training",
    routineValue: "Has a recurring weekly swimming routine",
  },
  {
    id: "skiing",
    kind: "interest",
    tag: "skiing",
    pattern:
      /\b(?:ski trip|skiing|snowboard(?:ing)?|ikon pass|epic pass|lift ticket|apres ski)\b/i,
    value: "Enjoys skiing and snowboarding",
  },
  {
    id: "surfing",
    kind: "interest",
    tag: "surfing",
    pattern: /\b(?:surf(?:ing)?|dawn patrol|surfboard|paddleboard|kitesurf)\b/i,
    value: "Enjoys surfing and ocean sports",
  },
  {
    id: "golf",
    kind: "interest",
    tag: "golf",
    pattern: /\b(?:tee time|golf course|driving range|golf club|topgolf)\b/i,
    value: "Enjoys playing golf",
  },
  {
    id: "team_sports",
    kind: "interest",
    tag: "team_sports",
    pattern:
      /\b(?:pickup basketball|soccer league|volleyball league|ultimate frisbee|softball league|rec league)\b/i,
    value: "Plays recreational team sports",
    routineValue: "Plays in a recurring recreational sports league",
  },
  {
    id: "camping",
    kind: "interest",
    tag: "camping",
    pattern:
      /\b(?:campsite|camping trip|hipcamp|recreation\.gov|glamping|outdoor gear)\b/i,
    value: "Enjoys camping and weekend trips outdoors",
  },
  {
    id: "sailing_kayaking",
    kind: "interest",
    tag: "watersports",
    pattern: /\b(?:sailing|kayak(?:ing)?|rowing|crew practice|boating)\b/i,
    value: "Enjoys sailing, kayaking, or rowing",
    routineValue: "Has a recurring rowing or watersports routine",
  },

  // ---- Fitness & Wellness (6) ----
  {
    id: "yoga",
    kind: "interest",
    tag: "yoga",
    pattern:
      /\b(?:yoga|vinyasa|ashtanga|corepower|hot yoga|meditation class)\b/i,
    value: "Practices yoga and mindful movement",
    routineValue: "Has a recurring weekly yoga routine",
  },
  {
    id: "pilates",
    kind: "interest",
    tag: "pilates",
    pattern: /\b(?:pilates|reformer|solidcore|barre class|club pilates)\b/i,
    value: "Enjoys pilates and studio classes",
    routineValue: "Has a recurring weekly pilates routine",
  },
  {
    id: "strength_fitness",
    kind: "interest",
    tag: "fitness",
    pattern:
      /\b(?:classpass|mindbody|equinox|crossfit|barry's|strength training|weightlifting|gym session|personal trainer|hyrox)\b/i,
    value: "Prioritizes regular gym workouts and fitness classes",
    routineValue: "Maintains a recurring weekly gym or fitness routine",
  },
  {
    id: "martial_arts",
    kind: "interest",
    tag: "martial_arts",
    pattern:
      /\b(?:boxing class|muay thai|jiu[- ]?jitsu|bjj|kickboxing|fencing|judo)\b/i,
    value: "Trains in boxing or martial arts",
    routineValue: "Trains in boxing or martial arts every week",
  },
  {
    id: "sauna_recovery",
    kind: "interest",
    tag: "wellness",
    pattern:
      /\b(?:sauna|cold plunge|bathhouse|contrast therapy|breathwork|spa reservation)\b/i,
    value: "Enjoys sauna, cold plunge, and recovery rituals",
    routineValue: "Has a recurring sauna or wellness routine",
  },
  {
    id: "dance",
    kind: "interest",
    tag: "dance",
    pattern:
      /\b(?:salsa class|swing dance|dance studio|bachata|ballroom|contemporary dance)\b/i,
    value: "Enjoys social dancing and dance classes",
    routineValue: "Attends recurring weekly dance classes",
  },

  // ---- Dining, Coffee & Food (7) ----
  {
    id: "cooking",
    kind: "interest",
    tag: "cooking",
    pattern:
      /\b(?:cooking class|supper club|dinner party|fermentation|farmers market|potluck|recipe club)\b/i,
    value: "Enjoys cooking and food gatherings",
  },
  {
    id: "dining_out",
    kind: "interest",
    tag: "dining",
    pattern:
      /\b(?:resy|opentable|exploretock|tock reservation|omakase|tasting menu|michelin|restaurant reservation|brunch reservation)\b/i,
    value: "Enjoys exploring restaurants and dining out",
  },
  {
    id: "coffee",
    kind: "interest",
    tag: "coffee",
    pattern:
      /\b(?:coffee tasting|cupping|espresso|specialty coffee|cafe meetup|pour[- ]?over|roastery)\b/i,
    value: "Enjoys specialty coffee and cafe meetups",
  },
  {
    id: "wine",
    kind: "interest",
    tag: "wine",
    pattern:
      /\b(?:wine tasting|natural wine|wine club|vineyard|sommelier|wine bar)\b/i,
    value: "Enjoys wine tastings and wine bars",
  },
  {
    id: "cocktails_beer",
    kind: "interest",
    tag: "craft_drinks",
    pattern:
      /\b(?:cocktail bar|speakeasy|brewery|taproom|craft beer|whiskey tasting)\b/i,
    value: "Enjoys craft cocktails and local breweries",
  },
  {
    id: "baking",
    kind: "interest",
    tag: "baking",
    pattern:
      /\b(?:baking class|sourdough|pastry class|bakery pop[- ]?up|patisserie)\b/i,
    value: "Enjoys baking and artisan pastries",
  },
  {
    id: "tea_matcha",
    kind: "interest",
    tag: "tea",
    pattern: /\b(?:tea ceremony|matcha bar|tea house|oolong|gongfu tea)\b/i,
    value: "Enjoys specialty tea and matcha spots",
  },

  // ---- Arts, Music, Film & Culture (9) ----
  {
    id: "live_music",
    kind: "interest",
    tag: "live_music",
    pattern:
      /\b(?:concert|live music|ticketmaster|stubhub|jazz club|music festival|symphony|philharmonic|open mic)\b/i,
    value: "Enjoys live music and concerts",
  },
  {
    id: "electronic_club",
    kind: "interest",
    tag: "nightlife_music",
    pattern:
      /\b(?:dice\.fm|resident advisor|ra\.co|dj set|vinyl night|listening bar|electronic music)\b/i,
    value: "Enjoys listening bars, DJ sets, and live electronic music",
  },
  {
    id: "film",
    kind: "interest",
    tag: "film",
    pattern:
      /\b(?:film festival|screening|cinema|letterboxd|movie night|alamo drafthouse|metrograph|ifc center|criterion)\b/i,
    value: "Enjoys film screenings and cinema",
  },
  {
    id: "photography",
    kind: "interest",
    tag: "photography",
    pattern:
      /\b(?:photo walk|photography|darkroom|film lab|camera club|35mm|analog film)\b/i,
    value: "Enjoys photography and photo walks",
  },
  {
    id: "ceramics",
    kind: "interest",
    tag: "ceramics",
    pattern: /\b(?:pottery|ceramics studio|kiln|wheel throwing|clay studio)\b/i,
    value: "Enjoys ceramics and pottery",
    routineValue: "Has a recurring weekly pottery or ceramics studio routine",
  },
  {
    id: "museums_art",
    kind: "interest",
    tag: "art_museums",
    pattern:
      /\b(?:museum|art gallery|gallery opening|exhibition|moma|whitney|guggenheim|sfmoma|art fair|printmaking|life drawing)\b/i,
    value: "Enjoys museums, galleries, and visual arts",
  },
  {
    id: "theater_comedy",
    kind: "interest",
    tag: "comedy_theater",
    pattern:
      /\b(?:stand[- ]?up comedy|comedy cellar|improv|broadway|theater ticket|playhouse|opera)\b/i,
    value: "Enjoys live comedy, improv, and theater",
  },
  {
    id: "playing_music",
    kind: "interest",
    tag: "music_making",
    pattern:
      /\b(?:band practice|rehearsal studio|piano lesson|guitar lesson|jam session|ableton|music production|choir)\b/i,
    value: "Plays instruments or makes music",
    routineValue: "Has a recurring weekly music practice or rehearsal routine",
  },
  {
    id: "fashion_design",
    kind: "interest",
    tag: "fashion",
    pattern:
      /\b(?:sample sale|vintage market|fashion week|sewing class|tailoring|flea market|thrift)\b/i,
    value: "Enjoys fashion, vintage markets, and styling",
  },

  // ---- Books, Ideas, Games & Community (8) ----
  {
    id: "books",
    kind: "interest",
    tag: "reading",
    pattern:
      /\b(?:book club|reading group|bookstore event|author talk|literary salon|goodreads)\b/i,
    value: "Enjoys books and reading groups",
    routineValue: "Participates in a recurring book club or reading group",
  },
  {
    id: "newsletters_essays",
    kind: "interest",
    tag: "essays_reading",
    pattern:
      /\b(?:substack|longform|essay club|salon discussion|stratechery)\b/i,
    value: "Follows independent writers, newsletters, and essayists",
  },
  {
    id: "board_games",
    kind: "interest",
    tag: "board_games",
    pattern:
      /\b(?:board game|chess club|mahjong|tabletop|poker night|catan|d&d|dungeons)\b/i,
    value: "Enjoys tabletop games, chess, and game nights",
    routineValue: "Hosts or joins recurring weekly game nights",
  },
  {
    id: "video_games",
    kind: "interest",
    tag: "gaming",
    pattern:
      /\b(?:steam|nintendo|playstation|indie game|esports|lan party|game jam)\b/i,
    value: "Enjoys video games and indie gaming",
  },
  {
    id: "trivia_social",
    kind: "interest",
    tag: "trivia",
    pattern: /\b(?:trivia night|pub quiz|quiz night|karaoke)\b/i,
    value: "Enjoys trivia nights and casual group hangouts",
  },
  {
    id: "events_hosting",
    kind: "interest",
    tag: "social_events",
    pattern:
      /\b(?:lu\.ma|luma|partiful|eventbrite|meetup\.com|housewarming|rooftop party|salon night)\b/i,
    value: "Actively attends or hosts curated local events and gatherings",
  },
  {
    id: "podcasts_media",
    kind: "interest",
    tag: "podcasts",
    pattern:
      /\b(?:podcast recording|live podcast|radio show|audio storytelling)\b/i,
    value: "Enjoys podcasts and live audio events",
  },
  {
    id: "architecture_home",
    kind: "interest",
    tag: "architecture",
    pattern:
      /\b(?:architecture tour|urbanism|interior design|furniture design|botanical garden|gardening club)\b/i,
    value: "Enjoys architecture, urban design, and interiors",
  },

  // ---- Travel & Mobility (4) ----
  {
    id: "travel_air_hotel",
    kind: "interest",
    tag: "travel",
    pattern:
      /\b(?:boarding pass|flight confirmation|airline confirmation|e-?ticket|delta air|united airlines|american airlines|jetblue|southwest airlines|alaska airlines|british airways|air france|lufthansa|hotel confirmation|airbnb|vrbo|check-?in reminder|trip confirmation|itinerary)\b/i,
    value: "Enjoys traveling and exploring new places",
  },
  {
    id: "travel_rail",
    kind: "interest",
    tag: "travel_rail",
    pattern:
      /\b(?:amtrak|eurostar|acela|brightline|rail pass|scenic train|road trip)\b/i,
    value: "Enjoys train travel and weekend getaways",
  },
  {
    id: "travel_international",
    kind: "interest",
    tag: "international_travel",
    pattern:
      /\b(?:international flight|global entry|currency exchange|embassy|customs form|lounge pass)\b/i,
    value: "Travels internationally",
  },
  {
    id: "pets_animals",
    kind: "interest",
    tag: "dogs_pets",
    pattern: /\b(?:dog park|puppy training|rover\.com|dog walker|cat cafe)\b/i,
    value: "Loves spending time with dogs or pets",
  },

  // ---- Startups, Tech, Career, Creativity & Community Goals (10) ----
  {
    id: "startups",
    kind: "goal",
    tag: "founders",
    pattern:
      /\b(?:founder dinner|demo day|hackathon|pitch night|startup meetup|y combinator|founder salon|cofounder)\b/i,
    value: "Interested in meeting founders and builders",
  },
  {
    id: "design_tech",
    kind: "goal",
    tag: "tech_design",
    pattern:
      /\b(?:design systems|product meetup|engineering meetup|figma config|conference pass|tech talk|ux meetup)\b/i,
    value:
      "Interested in connecting with product, design, and engineering peers",
  },
  {
    id: "ai_builders",
    kind: "goal",
    tag: "ai_builders",
    pattern:
      /\b(?:ai meetup|ai salon|llm hackathon|ml paper|ai engineer|robotics meetup|deep tech)\b/i,
    value: "Interested in connecting with AI and deep-tech builders",
  },
  {
    id: "investing_venture",
    kind: "goal",
    tag: "investing",
    pattern:
      /\b(?:angel syndicate|venture dinner|lp summit|seed stage|investor mixer|angel list)\b/i,
    value: "Interested in startup investing and venture communities",
  },
  {
    id: "hardware_makers",
    kind: "interest",
    tag: "makers",
    pattern:
      /\b(?:makerspace|woodworking|3d printing|open source meetup|electronics lab|hardware meetup)\b/i,
    value: "Enjoys hands-on building, hardware, and makerspaces",
    routineValue: "Spends regular time at a workshop or makerspace",
  },
  {
    id: "writing_creators",
    kind: "goal",
    tag: "writing",
    pattern:
      /\b(?:writing group|writers workshop|screenwriting|zine fest|newsletter workshop|creator meetup)\b/i,
    value: "Interested in connecting with writers and creative peers",
    routineValue: "Meets regularly with a writing or critique group",
  },
  {
    id: "language_learning",
    kind: "goal",
    tag: "languages",
    pattern:
      /\b(?:language exchange|spanish class|french class|japanese class|mandarin class|italian class|italki|duolingo)\b/i,
    value: "Actively learning languages and practicing conversation",
    routineValue: "Has a recurring weekly language practice routine",
  },
  {
    id: "mentoring_coaching",
    kind: "goal",
    tag: "mentoring",
    pattern:
      /\b(?:office hours|mentorship|career coaching|advisory session|executive coach|fellowship)\b/i,
    value: "Enjoys mentorship, office hours, and peer learning",
  },
  {
    id: "volunteering",
    kind: "goal",
    tag: "volunteering",
    pattern:
      /\b(?:volunteer shift|food bank|community garden|park cleanup|mutual aid|habitat for humanity|mentoring youth)\b/i,
    value: "Active in local volunteering and community projects",
    routineValue: "Volunteers on a recurring community schedule",
  },
  {
    id: "climate_sustainability",
    kind: "goal",
    tag: "climate",
    pattern:
      /\b(?:climate tech|climate week|sustainability meetup|clean energy|urban farming|compost)\b/i,
    value: "Interested in climate, clean tech, and sustainability communities",
  },
];

const GENERIC_EVENT_TITLES = new Set([
  "",
  "busy",
  "hold",
  "blocked",
  "block",
  "meeting",
  "sync",
  "call",
  "chat",
  "catch up",
  "catchup",
  "check in",
  "checkin",
  "1:1",
  "1 1",
  "one on one",
  "lunch",
  "dinner",
  "breakfast",
  "coffee",
  "ooo",
  "out of office",
  "pto",
  "focus",
  "focus time",
  "no meetings",
  "work",
  "standup",
  "stand up",
  "weekly sync",
  "team sync",
  "all hands",
  "review",
  "interview",
  "reminder",
  "task",
  "todo",
]);

const CALENDAR_TRAVEL_PATTERN =
  /\b(?:flight|fly to|flying to|airport|hotel|airbnb|road trip|out of town|out of office|ooo|vacation|travel day|conference trip)\b/i;

const VIRTUAL_LOCATION_PATTERN =
  /\b(?:zoom\.us|meet\.google\.com|teams\.microsoft\.com|webex\.com|whereby\.com|around\.co|huddle|google meet|zoom meeting|microsoft teams|virtual|remote)\b/i;

function zonedParts(
  epochMs: number,
  timeZone: string,
): { weekday: string; hour: number; dayKey: string } | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "numeric",
      hour12: false,
    }).formatToParts(new Date(epochMs));
    const weekday = parts.find((part) => part.type === "weekday")?.value;
    const year = parts.find((part) => part.type === "year")?.value;
    const month = parts.find((part) => part.type === "month")?.value;
    const day = parts.find((part) => part.type === "day")?.value;
    const rawHour = Number(parts.find((part) => part.type === "hour")?.value);
    if (!weekday || !year || !month || !day || !Number.isFinite(rawHour)) {
      return null;
    }
    return {
      weekday,
      hour: rawHour === 24 ? 0 : rawHour,
      dayKey: `${year}-${month}-${day}`,
    };
  } catch {
    return null;
  }
}

function normalizeEventClusterKey(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\b\d+\b/g, " ")
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractSenderDisplayName(from: string | null | undefined): string {
  if (!from) return "";
  const withoutAngleEmail = from.replace(/<[^>]*>/g, " ");
  const withoutBareEmail = withoutAngleEmail.replace(
    /\b[^\s@]+@[^\s@]+\.[^\s@]+\b/g,
    " ",
  );
  return withoutBareEmail.replace(/["']/g, " ").replace(/\s+/g, " ").trim();
}

function mergeBusyIntervals(
  intervals: readonly ManagedGoogleFreeBusyInterval[],
  windowStart: number,
  windowEnd: number,
): ManagedGoogleFreeBusyInterval[] {
  const clipped: ManagedGoogleFreeBusyInterval[] = [];
  for (const interval of intervals) {
    if (
      !Number.isFinite(interval.start) ||
      !Number.isFinite(interval.end) ||
      interval.end <= interval.start
    ) {
      continue;
    }
    const start = Math.max(windowStart, interval.start);
    const end = Math.min(windowEnd, interval.end);
    if (end > start) {
      clipped.push({ start, end });
    }
  }
  clipped.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: ManagedGoogleFreeBusyInterval[] = [];
  for (const interval of clipped) {
    const prev = merged[merged.length - 1];
    if (prev && interval.start <= prev.end) {
      prev.end = Math.max(prev.end, interval.end);
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

function deriveBusyFromCalendarEvents(
  events: readonly ManagedGoogleCalendarEvent[] | undefined,
): ManagedGoogleFreeBusyInterval[] {
  const out: ManagedGoogleFreeBusyInterval[] = [];
  for (const event of events ?? []) {
    if (event.status === "cancelled" || event.isAllDay) continue;
    const start = Date.parse(event.startAt);
    const end = Date.parse(event.endAt);
    if (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      end > start &&
      end - start <= 16 * 3_600_000
    ) {
      out.push({ start, end });
    }
  }
  return out;
}

function summarizeAvailabilitySuggestions(args: {
  connectionId: string;
  busy: readonly ManagedGoogleFreeBusyInterval[];
  windowStart: number;
  windowEnd: number;
  timezone: string;
  nowMs: number;
}): NetworkSourceSuggestion[] {
  const stepMs = 60 * 60_000;
  // Sample the FULL requested window (up to NETWORK_COLLECTION_MAX_WINDOW_MS = 31d)
  // so busy days past day 8/14 are never misclassified as free.
  const maxSampleEnd = Math.min(
    args.windowEnd,
    args.windowStart + NETWORK_COLLECTION_MAX_WINDOW_MS,
  );
  const buckets = {
    weekdayEvenings: { free: 0, total: 0 },
    weekendAfternoons: { free: 0, total: 0 },
    weekendMornings: { free: 0, total: 0 },
    weekdayMornings: { free: 0, total: 0 },
  };
  for (let t = args.windowStart; t + stepMs <= maxSampleEnd; t += stepMs) {
    const zoned = zonedParts(t, args.timezone);
    if (!zoned) continue;
    const isWeekend = zoned.weekday === "Sat" || zoned.weekday === "Sun";
    const isBusy = args.busy.some(
      (interval) => interval.start < t + stepMs && t < interval.end,
    );
    if (!isWeekend && zoned.hour >= 18 && zoned.hour < 21) {
      buckets.weekdayEvenings.total += 1;
      if (!isBusy) buckets.weekdayEvenings.free += 1;
    } else if (isWeekend && zoned.hour >= 12 && zoned.hour < 18) {
      buckets.weekendAfternoons.total += 1;
      if (!isBusy) buckets.weekendAfternoons.free += 1;
    } else if (isWeekend && zoned.hour >= 8 && zoned.hour < 12) {
      buckets.weekendMornings.total += 1;
      if (!isBusy) buckets.weekendMornings.free += 1;
    } else if (!isWeekend && zoned.hour >= 9 && zoned.hour < 12) {
      buckets.weekdayMornings.total += 1;
      if (!isBusy) buckets.weekdayMornings.free += 1;
    }
  }

  const observedAt = Math.min(
    Math.max(args.windowStart, args.nowMs),
    args.windowEnd - 1,
  );
  if (
    !Number.isSafeInteger(observedAt) ||
    observedAt < args.windowStart ||
    observedAt >= args.windowEnd
  ) {
    return [];
  }

  const out: NetworkSourceSuggestion[] = [];
  if (
    buckets.weekdayEvenings.total >= 6 &&
    buckets.weekdayEvenings.free / buckets.weekdayEvenings.total >= 0.7
  ) {
    out.push({
      connectionId: args.connectionId,
      source: "google_calendar",
      observedAt,
      kind: "availability_pattern",
      value: "Usually free on weekday evenings",
      tags: ["availability:weekday_evenings"],
      confidence: Math.min(
        0.9,
        Number(
          (
            buckets.weekdayEvenings.free / buckets.weekdayEvenings.total
          ).toFixed(2),
        ),
      ),
      scope: "agent_private",
    });
  }
  if (
    buckets.weekendAfternoons.total >= 4 &&
    buckets.weekendAfternoons.free / buckets.weekendAfternoons.total >= 0.7
  ) {
    out.push({
      connectionId: args.connectionId,
      source: "google_calendar",
      observedAt,
      kind: "availability_pattern",
      value: "Usually free on weekend afternoons",
      tags: ["availability:weekend_afternoons"],
      confidence: Math.min(
        0.9,
        Number(
          (
            buckets.weekendAfternoons.free / buckets.weekendAfternoons.total
          ).toFixed(2),
        ),
      ),
      scope: "agent_private",
    });
  }
  if (
    buckets.weekendMornings.total >= 4 &&
    buckets.weekendMornings.free / buckets.weekendMornings.total >= 0.75
  ) {
    out.push({
      connectionId: args.connectionId,
      source: "google_calendar",
      observedAt,
      kind: "availability_pattern",
      value: "Usually free on weekend mornings",
      tags: ["availability:weekend_mornings"],
      confidence: Math.min(
        0.88,
        Number(
          (
            buckets.weekendMornings.free / buckets.weekendMornings.total
          ).toFixed(2),
        ),
      ),
      scope: "agent_private",
    });
  }
  if (
    buckets.weekdayMornings.total >= 6 &&
    buckets.weekdayMornings.free / buckets.weekdayMornings.total <= 0.3
  ) {
    out.push({
      connectionId: args.connectionId,
      source: "google_calendar",
      observedAt,
      kind: "availability_pattern",
      value: "Usually busy during weekday mornings",
      tags: ["availability:weekday_mornings_busy"],
      confidence: Math.min(
        0.9,
        Number(
          (
            1 -
            buckets.weekdayMornings.free / buckets.weekdayMornings.total
          ).toFixed(2),
        ),
      ),
      scope: "agent_private",
    });
  }
  return out;
}

interface CalendarBehaviorMiningResult {
  recurringRuleHits: Map<
    string,
    { rule: SignalRule; distinctDays: number; latestObservedAt: number }
  >;
  rhythmSuggestions: NetworkSourceSuggestion[];
  travelDaysCount: number;
  hasUpcomingTravel: boolean;
  latestTravelObservedAt: number;
}

function mineCalendarRoutinesAndWorkRhythm(args: {
  connectionId: string;
  events: readonly ManagedGoogleCalendarEvent[];
  windowStart: number;
  windowEnd: number;
  timezone: string;
  nowMs: number;
}): CalendarBehaviorMiningResult {
  const clusters = new Map<
    string,
    {
      sampleHaystack: string;
      days: Set<string>;
      hours: number[];
      latestObservedAt: number;
    }
  >();

  let weekdayTimedCount = 0;
  let earlyStartCount = 0;
  let lateWorkCount = 0;
  let remoteMeetings = 0;
  let inPersonMeetings = 0;
  let eveningWeekendGroupSocial = 0;
  let eveningWeekendOneOnOne = 0;
  let latestRhythmObservedAt = Math.min(
    Math.max(args.windowStart, args.nowMs),
    args.windowEnd - 1,
  );
  const weekdayMeetingCountsByDow = new Map<string, Map<string, number>>();
  const travelDays = new Set<string>();
  let hasUpcomingTravel = false;
  let latestTravelObservedAt = args.windowStart;

  // Initialize observed weekday day-keys across the window so open focus days
  // include zero-meeting weekdays.
  for (
    let t = args.windowStart;
    t <
    Math.min(
      args.windowEnd,
      args.windowStart + NETWORK_COLLECTION_MAX_WINDOW_MS,
    );
    t += 12 * 3_600_000
  ) {
    const zp = zonedParts(t, args.timezone);
    if (!zp || zp.weekday === "Sat" || zp.weekday === "Sun") continue;
    let dowMap = weekdayMeetingCountsByDow.get(zp.weekday);
    if (!dowMap) {
      dowMap = new Map<string, number>();
      weekdayMeetingCountsByDow.set(zp.weekday, dowMap);
    }
    if (!dowMap.has(zp.dayKey)) dowMap.set(zp.dayKey, 0);
  }

  for (const event of args.events) {
    if (event.status === "cancelled") continue;
    const startMs = Date.parse(event.startAt);
    const endMs = Date.parse(event.endAt);
    if (
      !validObservedAt(
        "google_calendar",
        startMs,
        args.windowStart,
        args.windowEnd,
        args.nowMs,
      )
    ) {
      continue;
    }
    const startZoned = zonedParts(startMs, args.timezone);
    if (!startZoned) continue;
    const haystack = `${event.title ?? ""} ${event.location ?? ""} ${event.description ?? ""}`;

    // Multi-day or travel-titled events -> abstract mobility signal only
    const durationMs =
      Number.isFinite(endMs) && endMs > startMs ? endMs - startMs : 0;
    if (
      CALENDAR_TRAVEL_PATTERN.test(haystack) ||
      (event.isAllDay &&
        durationMs >= 2 * 86_400_000 &&
        /\b(?:trip|travel|flight|vacation|conference)\b/i.test(haystack))
    ) {
      travelDays.add(startZoned.dayKey);
      if (startMs > args.nowMs) hasUpcomingTravel = true;
      if (startMs > latestTravelObservedAt) latestTravelObservedAt = startMs;
    }

    if (event.isAllDay || durationMs <= 0 || durationMs > 12 * 3_600_000) {
      continue;
    }

    // Recurring event clustering (distinct calendar days >= 2)
    const clusterKey = normalizeEventClusterKey(event.title ?? "");
    if (clusterKey.length >= 3 && !GENERIC_EVENT_TITLES.has(clusterKey)) {
      const existing = clusters.get(clusterKey);
      if (existing) {
        existing.days.add(startZoned.dayKey);
        existing.hours.push(startZoned.hour);
        if (startMs > existing.latestObservedAt) {
          existing.latestObservedAt = startMs;
        }
      } else {
        clusters.set(clusterKey, {
          sampleHaystack: `${event.title ?? ""} ${event.location ?? ""}`,
          days: new Set([startZoned.dayKey]),
          hours: [startZoned.hour],
          latestObservedAt: startMs,
        });
      }
    }

    const isWeekend =
      startZoned.weekday === "Sat" || startZoned.weekday === "Sun";
    const endZoned = zonedParts(endMs, args.timezone);
    const hasConference =
      Boolean(event.conferenceLink?.trim()) ||
      VIRTUAL_LOCATION_PATTERN.test(event.location ?? "");
    const hasPhysicalLocation =
      Boolean(event.location?.trim()) &&
      !hasConference &&
      !/^https?:\/\//i.test(event.location.trim());

    if (!isWeekend) {
      weekdayTimedCount += 1;
      const dowMap = weekdayMeetingCountsByDow.get(startZoned.weekday);
      if (dowMap) {
        dowMap.set(startZoned.dayKey, (dowMap.get(startZoned.dayKey) ?? 0) + 1);
      }
      if (startZoned.hour >= 5 && startZoned.hour < 9) {
        earlyStartCount += 1;
      }
      if (
        endZoned &&
        endZoned.hour >= 18 &&
        startZoned.hour >= 15 &&
        (hasConference || (event.attendees?.length ?? 0) >= 2)
      ) {
        lateWorkCount += 1;
      }
      if (startZoned.hour >= 8 && startZoned.hour < 18) {
        if (hasConference) remoteMeetings += 1;
        else if (hasPhysicalLocation) inPersonMeetings += 1;
      }
    }

    // Evening / weekend social cadence (non-conference social events)
    const isSocialWindow = isWeekend || startZoned.hour >= 18;
    const attendeeCount = event.attendees?.length ?? 0;
    if (isSocialWindow && !hasConference) {
      if (
        attendeeCount >= 3 ||
        /\b(?:dinner|drinks|party|hangout|brunch|game night|luma|partiful|supper club)\b/i.test(
          `${event.title ?? ""} ${event.location ?? ""}`,
        )
      ) {
        eveningWeekendGroupSocial += 1;
      } else if (attendeeCount === 2) {
        eveningWeekendOneOnOne += 1;
      }
    }

    if (startMs > latestRhythmObservedAt && startMs < args.windowEnd) {
      latestRhythmObservedAt = startMs;
    }
  }

  // Match recurring clusters (>=2 distinct days) against abstract signal rules
  const recurringRuleHits = new Map<
    string,
    { rule: SignalRule; distinctDays: number; latestObservedAt: number }
  >();
  let recurringMorningRoutines = 0;
  let recurringEveningRoutines = 0;

  for (const cluster of clusters.values()) {
    if (cluster.days.size < 2) continue;
    const avgHour =
      cluster.hours.reduce((sum, h) => sum + h, 0) / cluster.hours.length;
    if (avgHour >= 6 && avgHour < 9.5) recurringMorningRoutines += 1;
    else if (avgHour >= 17 && avgHour < 21.5) recurringEveningRoutines += 1;

    for (const rule of NETWORK_PROFILE_SIGNAL_RULES) {
      if (!rule.pattern.test(cluster.sampleHaystack)) continue;
      const key = `${rule.kind}:${rule.id}`;
      const prev = recurringRuleHits.get(key);
      if (
        !prev ||
        cluster.days.size > prev.distinctDays ||
        cluster.latestObservedAt > prev.latestObservedAt
      ) {
        recurringRuleHits.set(key, {
          rule,
          distinctDays: cluster.days.size,
          latestObservedAt: cluster.latestObservedAt,
        });
      }
    }
  }

  const rhythmSuggestions: NetworkSourceSuggestion[] = [];
  const validRhythmTime = validObservedAt(
    "google_calendar",
    latestRhythmObservedAt,
    args.windowStart,
    args.windowEnd,
    args.nowMs,
  );

  if (validRhythmTime) {
    // Work modality (remote vs in-person vs hybrid)
    const categorizedMeetings = remoteMeetings + inPersonMeetings;
    if (categorizedMeetings >= 4) {
      const remoteRatio = remoteMeetings / categorizedMeetings;
      const inPersonRatio = inPersonMeetings / categorizedMeetings;
      if (remoteRatio >= 0.7) {
        rhythmSuggestions.push({
          connectionId: args.connectionId,
          source: "google_calendar",
          observedAt: latestRhythmObservedAt,
          kind: "availability_pattern",
          value: "Mostly works remotely with video calls during the week",
          tags: ["work:remote", "lifestyle:remote_work"],
          confidence: Math.min(
            0.92,
            Number((0.65 + remoteRatio * 0.25).toFixed(2)),
          ),
          scope: "agent_private",
        });
      } else if (inPersonRatio >= 0.6) {
        rhythmSuggestions.push({
          connectionId: args.connectionId,
          source: "google_calendar",
          observedAt: latestRhythmObservedAt,
          kind: "availability_pattern",
          value: "Spends much of the workweek at in-person locations",
          tags: ["work:in_person", "lifestyle:in_person"],
          confidence: Math.min(
            0.9,
            Number((0.65 + inPersonRatio * 0.25).toFixed(2)),
          ),
          scope: "agent_private",
        });
      } else if (remoteMeetings >= 2 && inPersonMeetings >= 2) {
        rhythmSuggestions.push({
          connectionId: args.connectionId,
          source: "google_calendar",
          observedAt: latestRhythmObservedAt,
          kind: "availability_pattern",
          value:
            "Splits the workweek between remote video calls and in-person meetings",
          tags: ["work:hybrid", "lifestyle:hybrid_work"],
          confidence: 0.8,
          scope: "agent_private",
        });
      }
    }

    // Early-bird / late-work schedule rhythm
    if (
      weekdayTimedCount >= 5 &&
      earlyStartCount >= 3 &&
      earlyStartCount / weekdayTimedCount >= 0.3
    ) {
      rhythmSuggestions.push({
        connectionId: args.connectionId,
        source: "google_calendar",
        observedAt: latestRhythmObservedAt,
        kind: "availability_pattern",
        value: "Tends to start the day early on weekdays",
        tags: ["work:early_start", "routine:morning_rhythm"],
        confidence: 0.82,
        scope: "agent_private",
      });
    } else if (recurringMorningRoutines >= 1) {
      rhythmSuggestions.push({
        connectionId: args.connectionId,
        source: "google_calendar",
        observedAt: latestRhythmObservedAt,
        kind: "availability_pattern",
        value: "Keeps a recurring morning routine during the week",
        tags: ["routine:morning_rhythm"],
        confidence: 0.78,
        scope: "agent_private",
      });
    }

    if (lateWorkCount >= 4) {
      rhythmSuggestions.push({
        connectionId: args.connectionId,
        source: "google_calendar",
        observedAt: latestRhythmObservedAt,
        kind: "availability_pattern",
        value: "Often has late-afternoon or early-evening work blocks",
        tags: ["work:late_hours"],
        confidence: 0.8,
        scope: "agent_private",
      });
    } else if (recurringEveningRoutines >= 1) {
      rhythmSuggestions.push({
        connectionId: args.connectionId,
        source: "google_calendar",
        observedAt: latestRhythmObservedAt,
        kind: "availability_pattern",
        value: "Has recurring evening activities during the week",
        tags: ["routine:evening_activities"],
        confidence: 0.78,
        scope: "agent_private",
      });
    }

    // Open focus days (at least one weekday averaging <= 1 meeting across >= 2 weeks
    // while busy weekdays average >= 3 meetings)
    const dowAverages: number[] = [];
    let hasLightFocusDay = false;
    let hasBusyMeetingDay = false;
    for (const dayCounts of weekdayMeetingCountsByDow.values()) {
      if (dayCounts.size < 2) continue;
      const values = [...dayCounts.values()];
      const avg = values.reduce((a, b) => a + b, 0) / values.length;
      dowAverages.push(avg);
      if (avg <= 1) hasLightFocusDay = true;
      if (avg >= 3) hasBusyMeetingDay = true;
    }
    if (dowAverages.length >= 3 && hasLightFocusDay && hasBusyMeetingDay) {
      rhythmSuggestions.push({
        connectionId: args.connectionId,
        source: "google_calendar",
        observedAt: latestRhythmObservedAt,
        kind: "availability_pattern",
        value:
          "Keeps lighter focus days on certain weekdays between heavier meeting days",
        tags: ["work:focus_days", "availability:open_focus_days"],
        confidence: 0.82,
        scope: "agent_private",
      });
    }

    // Social cadence (group vs 1:1 on evenings/weekends)
    if (eveningWeekendGroupSocial >= 3) {
      rhythmSuggestions.push({
        connectionId: args.connectionId,
        source: "google_calendar",
        observedAt: latestRhythmObservedAt,
        kind: "availability_pattern",
        value: "Enjoys regular group social plans on evenings or weekends",
        tags: ["lifestyle:group_social", "routine:social_cadence"],
        confidence: Math.min(
          0.9,
          Number((0.65 + eveningWeekendGroupSocial * 0.05).toFixed(2)),
        ),
        scope: "agent_private",
      });
    } else if (eveningWeekendOneOnOne >= 3) {
      rhythmSuggestions.push({
        connectionId: args.connectionId,
        source: "google_calendar",
        observedAt: latestRhythmObservedAt,
        kind: "availability_pattern",
        value: "Enjoys regular one-on-one catch-ups on evenings or weekends",
        tags: ["lifestyle:one_on_one_social", "routine:social_cadence"],
        confidence: Math.min(
          0.88,
          Number((0.65 + eveningWeekendOneOnOne * 0.05).toFixed(2)),
        ),
        scope: "agent_private",
      });
    }
  }

  return {
    recurringRuleHits,
    rhythmSuggestions,
    travelDaysCount: travelDays.size,
    hasUpcomingTravel,
    latestTravelObservedAt,
  };
}

function validObservedAt(
  source: NetworkProfileSuggestionSource,
  observedAt: number,
  windowStart: number,
  windowEnd: number,
  nowMs: number,
): boolean {
  if (
    !Number.isSafeInteger(observedAt) ||
    observedAt < windowStart ||
    observedAt >= windowEnd
  ) {
    return false;
  }
  return source === "google_calendar" ? true : observedAt <= nowMs;
}

/**
 * Extracts at most 10 abstract, privacy-safe `NetworkSourceSuggestion` entries
 * from bounded non-promo Gmail metadata and/or Google Calendar data. Never
 * echoes raw email text, subjects, sender names, PNRs, addresses, or event titles.
 */
export function extractPrivacySafeProfileSuggestions(args: {
  connectionId: string;
  windowStart: number;
  windowEnd: number;
  timezone: string;
  allowedKinds: readonly NetworkProfileSuggestionKind[];
  nowMs: number;
  gmailMessages?: readonly ManagedGoogleGmailMessage[];
  calendarEvents?: readonly ManagedGoogleCalendarEvent[];
  calendarBusy?: readonly ManagedGoogleFreeBusyInterval[];
}): NetworkSourceSuggestion[] {
  const allowed = new Set(args.allowedKinds);
  const scored = new Map<
    string,
    {
      rule: SignalRule;
      source: NetworkProfileSuggestionSource;
      count: number;
      latestObservedAt: number;
      isRecurringRoutine: boolean;
      extraTags: Set<string>;
      customValue?: string;
    }
  >();

  let gmailTravelCount = 0;
  let latestGmailTravelAt = args.windowStart;

  const observeText = (
    source: NetworkProfileSuggestionSource,
    haystack: string,
    observedAt: number,
    weight = 1,
  ) => {
    if (
      !validObservedAt(
        source,
        observedAt,
        args.windowStart,
        args.windowEnd,
        args.nowMs,
      )
    ) {
      return;
    }
    for (const rule of NETWORK_PROFILE_SIGNAL_RULES) {
      if (!allowed.has(rule.kind)) continue;
      if (!rule.pattern.test(haystack)) continue;
      if (
        source === "gmail" &&
        (rule.id === "travel_air_hotel" ||
          rule.id === "travel_rail" ||
          rule.id === "travel_international")
      ) {
        gmailTravelCount += 1;
        if (observedAt > latestGmailTravelAt) latestGmailTravelAt = observedAt;
      }
      const key = `${rule.kind}:${rule.id}`;
      const existing = scored.get(key);
      if (existing) {
        existing.count += weight;
        if (observedAt > existing.latestObservedAt) {
          existing.latestObservedAt = observedAt;
          existing.source = source;
        }
      } else {
        scored.set(key, {
          rule,
          source,
          count: weight,
          latestObservedAt: observedAt,
          isRecurringRoutine: false,
          extraTags: new Set(),
        });
      }
    }
  };

  for (const msg of args.gmailMessages ?? []) {
    if (msg.labels?.some((label) => EXCLUDED_GMAIL_LABELS.has(label))) {
      continue;
    }
    const receivedMs = Date.parse(msg.receivedAt);
    const domain = msg.fromEmail?.split("@")[1] ?? "";
    const senderName = extractSenderDisplayName(msg.from);
    const labelHints = (msg.labels ?? [])
      .filter((l) => !EXCLUDED_GMAIL_LABELS.has(l))
      .join(" ");
    const weight = msg.isImportant ? 1.25 : 1;
    // Classify internally on subject + sender display name + domain + snippet + labels;
    // ZERO raw input text is ever emitted in suggestion values.
    observeText(
      "gmail",
      `${msg.subject} ${senderName} ${domain} ${msg.snippet ?? ""} ${labelHints}`,
      receivedMs,
      weight,
    );
  }

  for (const event of args.calendarEvents ?? []) {
    if (event.status === "cancelled") continue;
    const startMs = Date.parse(event.startAt);
    // Classify on event title/location/description internally; emit only abstract taxonomy strings.
    observeText(
      "google_calendar",
      `${event.title} ${event.location ?? ""} ${event.description ?? ""}`,
      startMs,
    );
  }

  // Mine recurring calendar routines + work-rhythm / remote-vs-in-person / social cadence
  const calendarMining = mineCalendarRoutinesAndWorkRhythm({
    connectionId: args.connectionId,
    events: args.calendarEvents ?? [],
    windowStart: args.windowStart,
    windowEnd: args.windowEnd,
    timezone: args.timezone,
    nowMs: args.nowMs,
  });

  for (const [key, hit] of calendarMining.recurringRuleHits) {
    if (!allowed.has(hit.rule.kind)) continue;
    const existing = scored.get(key);
    const routineTag = `routine:${hit.rule.tag}`;
    const routineValue =
      hit.rule.routineValue ??
      `Has a recurring weekly routine around ${hit.rule.tag.replace(/_/g, " ")}`;
    if (existing) {
      existing.count += hit.distinctDays;
      existing.isRecurringRoutine = true;
      existing.extraTags.add(routineTag);
      existing.customValue = routineValue;
      if (hit.latestObservedAt > existing.latestObservedAt) {
        existing.latestObservedAt = hit.latestObservedAt;
        existing.source = "google_calendar";
      }
    } else {
      scored.set(key, {
        rule: hit.rule,
        source: "google_calendar",
        count: hit.distinctDays + 1,
        latestObservedAt: hit.latestObservedAt,
        isRecurringRoutine: true,
        extraTags: new Set([routineTag]),
        customValue: routineValue,
      });
    }
  }

  // Upgrade abstract travel signal when multiple trips or upcoming travel appear
  const totalTravelSignals = gmailTravelCount + calendarMining.travelDaysCount;
  if (allowed.has("interest") && totalTravelSignals >= 2) {
    const travelKey = "interest:travel_air_hotel";
    const existingTravel = scored.get(travelKey);
    const travelObservedAt = Math.max(
      latestGmailTravelAt,
      calendarMining.latestTravelObservedAt,
    );
    const travelSource: NetworkProfileSuggestionSource =
      calendarMining.latestTravelObservedAt > latestGmailTravelAt
        ? "google_calendar"
        : "gmail";
    if (existingTravel) {
      existingTravel.customValue = "Travels frequently";
      existingTravel.extraTags.add("travel:frequent");
      if (calendarMining.hasUpcomingTravel) {
        existingTravel.extraTags.add("travel:upcoming");
      }
      existingTravel.count = Math.max(existingTravel.count, totalTravelSignals);
    } else if (
      validObservedAt(
        travelSource,
        travelObservedAt,
        args.windowStart,
        args.windowEnd,
        args.nowMs,
      )
    ) {
      scored.set(travelKey, {
        rule: NETWORK_PROFILE_SIGNAL_RULES.find(
          (r) => r.id === "travel_air_hotel",
        ) as SignalRule,
        source: travelSource,
        count: totalTravelSignals,
        latestObservedAt: travelObservedAt,
        isRecurringRoutine: false,
        extraTags: new Set(
          calendarMining.hasUpcomingTravel
            ? ["travel:frequent", "travel:upcoming"]
            : ["travel:frequent"],
        ),
        customValue: "Travels frequently",
      });
    }
  } else if (
    allowed.has("interest") &&
    calendarMining.hasUpcomingTravel &&
    validObservedAt(
      "google_calendar",
      calendarMining.latestTravelObservedAt,
      args.windowStart,
      args.windowEnd,
      args.nowMs,
    )
  ) {
    const travelKey = "interest:travel_air_hotel";
    const existingTravel = scored.get(travelKey);
    if (existingTravel) {
      existingTravel.customValue = "Has upcoming travel plans";
      existingTravel.extraTags.add("travel:upcoming");
    } else {
      scored.set(travelKey, {
        rule: NETWORK_PROFILE_SIGNAL_RULES.find(
          (r) => r.id === "travel_air_hotel",
        ) as SignalRule,
        source: "google_calendar",
        count: 1,
        latestObservedAt: calendarMining.latestTravelObservedAt,
        isRecurringRoutine: false,
        extraTags: new Set(["travel:upcoming"]),
        customValue: "Has upcoming travel plans",
      });
    }
  }

  const scoredItems: Array<{
    suggestion: NetworkSourceSuggestion;
    score: number;
  }> = [];

  for (const entry of scored.values()) {
    const confidence = Math.min(
      0.95,
      Number(
        ((entry.isRecurringRoutine ? 0.68 : 0.55) + entry.count * 0.08).toFixed(
          2,
        ),
      ),
    );
    const tags = [...new Set([entry.rule.tag, ...entry.extraTags])];
    scoredItems.push({
      suggestion: {
        connectionId: args.connectionId,
        source: entry.source,
        observedAt: entry.latestObservedAt,
        kind: entry.rule.kind,
        value: entry.customValue ?? entry.rule.value,
        tags,
        confidence,
        scope: "agent_private",
      },
      score: (entry.isRecurringRoutine ? 10 : 0) + entry.count * 2 + confidence,
    });
  }

  if (
    allowed.has("availability_pattern") &&
    (args.calendarBusy !== undefined ||
      (args.calendarEvents !== undefined && args.calendarEvents.length > 0))
  ) {
    const combinedBusy = mergeBusyIntervals(
      [
        ...(args.calendarBusy ?? []),
        ...deriveBusyFromCalendarEvents(args.calendarEvents),
      ],
      args.windowStart,
      args.windowEnd,
    );
    const availSuggestions = summarizeAvailabilitySuggestions({
      connectionId: args.connectionId,
      busy: combinedBusy,
      windowStart: args.windowStart,
      windowEnd: args.windowEnd,
      timezone: args.timezone,
      nowMs: args.nowMs,
    });
    for (const s of [
      ...calendarMining.rhythmSuggestions,
      ...availSuggestions,
    ]) {
      scoredItems.push({
        suggestion: s,
        score:
          (s.tags.some((t) => t.startsWith("work:") || t.startsWith("routine:"))
            ? 8
            : 5) + s.confidence,
      });
    }
  }

  // Final defense-in-depth validation matching Network's ProfileSuggestions.propose().
  const validItems = scoredItems.filter(
    ({ suggestion }) =>
      allowed.has(suggestion.kind) &&
      isValidNetworkSuggestionValue(suggestion.value) &&
      validObservedAt(
        suggestion.source,
        suggestion.observedAt,
        args.windowStart,
        args.windowEnd,
        args.nowMs,
      ) &&
      Number.isFinite(suggestion.confidence) &&
      suggestion.confidence >= 0 &&
      suggestion.confidence <= 1 &&
      suggestion.tags.length <= 12 &&
      suggestion.tags.every(
        (tag) =>
          TAG_PATTERN.test(tag) &&
          !containsSensitiveTerm(tag.replace(/[_:]/gu, " ")),
      ),
  );

  // Deduplicate by (kind, value) keeping highest score, then select up to 10
  // with balanced representation across interest, goal, and availability_pattern.
  const deduped = new Map<
    string,
    { suggestion: NetworkSourceSuggestion; score: number }
  >();
  for (const item of validItems) {
    const key = `${item.suggestion.kind}:${item.suggestion.value}`;
    const prev = deduped.get(key);
    if (!prev || item.score > prev.score) {
      deduped.set(key, item);
    }
  }

  const byKind = {
    interest: [] as Array<{
      suggestion: NetworkSourceSuggestion;
      score: number;
    }>,
    goal: [] as Array<{ suggestion: NetworkSourceSuggestion; score: number }>,
    availability_pattern: [] as Array<{
      suggestion: NetworkSourceSuggestion;
      score: number;
    }>,
  };
  for (const item of deduped.values()) {
    byKind[item.suggestion.kind].push(item);
  }
  const sortDesc = (
    a: { suggestion: NetworkSourceSuggestion; score: number },
    b: { suggestion: NetworkSourceSuggestion; score: number },
  ) => b.score - a.score || b.suggestion.observedAt - a.suggestion.observedAt;
  byKind.interest.sort(sortDesc);
  byKind.goal.sort(sortDesc);
  byKind.availability_pattern.sort(sortDesc);

  const selected: Array<{
    suggestion: NetworkSourceSuggestion;
    score: number;
  }> = [];
  const quotas: Record<NetworkProfileSuggestionKind, number> = {
    interest: 5,
    goal: 2,
    availability_pattern: 3,
  };
  const overflow: Array<{
    suggestion: NetworkSourceSuggestion;
    score: number;
  }> = [];

  for (const kind of ["interest", "goal", "availability_pattern"] as const) {
    const list = byKind[kind];
    selected.push(...list.slice(0, quotas[kind]));
    overflow.push(...list.slice(quotas[kind]));
  }
  overflow.sort(sortDesc);
  while (selected.length < 10 && overflow.length > 0) {
    const next = overflow.shift();
    if (next) selected.push(next);
  }

  return selected
    .sort(sortDesc)
    .slice(0, 10)
    .map((item) => item.suggestion);
}
