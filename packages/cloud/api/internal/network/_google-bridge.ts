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

export interface NetworkGoogleOwnerCredential {
  connectionId: string;
  userId: string;
  organizationId: string;
  phoneNumber: string;
  scopes: string[];
  linkedAt: Date;
  tokenExpiresAt: Date | null;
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

interface SignalRule {
  id: string;
  kind: "interest" | "goal";
  tag: string;
  pattern: RegExp;
  value: string;
}

// Abstract, non-sensitive activity/hobby/career themes only. Raw subjects and
// event titles are NEVER copied into suggestion values.
const SIGNAL_RULES: readonly SignalRule[] = [
  {
    id: "climbing",
    kind: "interest",
    tag: "climbing",
    pattern:
      /\b(?:boulder(?:ing)?|rock climbing|climbing gym|belay|vital climbing|movement gym)\b/i,
    value: "Enjoys indoor or outdoor climbing",
  },
  {
    id: "running",
    kind: "interest",
    tag: "running",
    pattern:
      /\b(?:run club|half marathon|marathon|5k|10k|strava|trail run(?:ning)?)\b/i,
    value: "Enjoys running and run clubs",
  },
  {
    id: "cycling",
    kind: "interest",
    tag: "cycling",
    pattern: /\b(?:cycling|bike ride|peloton|gravel ride|bikepacking)\b/i,
    value: "Enjoys cycling and group rides",
  },
  {
    id: "hiking",
    kind: "interest",
    tag: "hiking",
    pattern: /\b(?:hiking|trailhead|alltrails|backpacking|national park)\b/i,
    value: "Enjoys hiking and outdoor trails",
  },
  {
    id: "live_music",
    kind: "interest",
    tag: "live_music",
    pattern:
      /\b(?:concert|live music|dice\.fm|resident advisor|ticketmaster|jazz club|music festival)\b/i,
    value: "Enjoys live music and concerts",
  },
  {
    id: "tennis",
    kind: "interest",
    tag: "tennis",
    pattern: /\b(?:tennis|pickleball|padel|court reservation)\b/i,
    value: "Plays racket sports like tennis, pickleball, or padel",
  },
  {
    id: "cooking",
    kind: "interest",
    tag: "cooking",
    pattern:
      /\b(?:cooking class|supper club|dinner party|fermentation|baking class|farmers market)\b/i,
    value: "Enjoys cooking and food gatherings",
  },
  {
    id: "coffee",
    kind: "interest",
    tag: "coffee",
    pattern:
      /\b(?:coffee tasting|cupping|espresso|specialty coffee|cafe meetup)\b/i,
    value: "Enjoys specialty coffee and cafe meetups",
  },
  {
    id: "film",
    kind: "interest",
    tag: "film",
    pattern: /\b(?:film festival|screening|cinema|letterboxd|movie night)\b/i,
    value: "Enjoys film screenings and cinema",
  },
  {
    id: "photography",
    kind: "interest",
    tag: "photography",
    pattern: /\b(?:photo walk|photography|darkroom|film lab|camera club)\b/i,
    value: "Enjoys photography and photo walks",
  },
  {
    id: "ceramics",
    kind: "interest",
    tag: "ceramics",
    pattern: /\b(?:pottery|ceramics studio|kiln|wheel throwing)\b/i,
    value: "Enjoys ceramics and pottery",
  },
  {
    id: "books",
    kind: "interest",
    tag: "reading",
    pattern: /\b(?:book club|reading group|bookstore event|author talk)\b/i,
    value: "Enjoys books and reading groups",
  },
  {
    id: "board_games",
    kind: "interest",
    tag: "board_games",
    pattern: /\b(?:board game|chess club|mahjong|tabletop|poker night)\b/i,
    value: "Enjoys tabletop games and chess",
  },
  {
    id: "startups",
    kind: "goal",
    tag: "founders",
    pattern:
      /\b(?:founder dinner|demo day|hackathon|pitch night|startup meetup|ai meetup)\b/i,
    value: "Interested in meeting founders and builders",
  },
  {
    id: "design_tech",
    kind: "goal",
    tag: "tech_design",
    pattern:
      /\b(?:design systems|product meetup|engineering meetup|open source meetup|conference pass)\b/i,
    value:
      "Interested in connecting with product, design, and engineering peers",
  },
];

function zonedHourAndWeekday(
  epochMs: number,
  timeZone: string,
): { weekday: string; hour: number } | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      hour: "numeric",
      hour12: false,
    }).formatToParts(new Date(epochMs));
    const weekday = parts.find((part) => part.type === "weekday")?.value;
    const rawHour = Number(parts.find((part) => part.type === "hour")?.value);
    if (!weekday || !Number.isFinite(rawHour)) return null;
    return { weekday, hour: rawHour === 24 ? 0 : rawHour };
  } catch {
    return null;
  }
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
  const maxSampleEnd = Math.min(
    args.windowEnd,
    args.windowStart + 14 * 86_400_000,
  );
  const buckets = {
    weekdayEvenings: { free: 0, total: 0 },
    weekendAfternoons: { free: 0, total: 0 },
    weekdayMornings: { free: 0, total: 0 },
  };
  for (let t = args.windowStart; t + stepMs <= maxSampleEnd; t += stepMs) {
    const zoned = zonedHourAndWeekday(t, args.timezone);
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
 * from bounded Gmail headers and/or Google Calendar data. Never echoes raw
 * email text, raw email subjects, or raw calendar event titles.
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
    }
  >();

  const observeText = (
    source: NetworkProfileSuggestionSource,
    haystack: string,
    observedAt: number,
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
    for (const rule of SIGNAL_RULES) {
      if (!allowed.has(rule.kind)) continue;
      if (!rule.pattern.test(haystack)) continue;
      const key = `${rule.kind}:${rule.id}`;
      const existing = scored.get(key);
      if (existing) {
        existing.count += 1;
        if (observedAt > existing.latestObservedAt) {
          existing.latestObservedAt = observedAt;
          existing.source = source;
        }
      } else {
        scored.set(key, {
          rule,
          source,
          count: 1,
          latestObservedAt: observedAt,
        });
      }
    }
  };

  for (const msg of args.gmailMessages ?? []) {
    const receivedMs = Date.parse(msg.receivedAt);
    const domain = msg.fromEmail?.split("@")[1] ?? "";
    // Classify on bounded metadata only (subject + sender domain); never return raw strings.
    observeText("gmail", `${msg.subject} ${domain}`, receivedMs);
  }

  for (const event of args.calendarEvents ?? []) {
    if (event.status === "cancelled") continue;
    const startMs = Date.parse(event.startAt);
    // Classify on event title/location internally; emit only abstract taxonomy statements.
    observeText("google_calendar", `${event.title} ${event.location}`, startMs);
  }

  const candidates: NetworkSourceSuggestion[] = [];
  for (const entry of [...scored.values()].sort(
    (a, b) => b.count - a.count || b.latestObservedAt - a.latestObservedAt,
  )) {
    const confidence = Math.min(
      0.95,
      Number((0.55 + entry.count * 0.1).toFixed(2)),
    );
    candidates.push({
      connectionId: args.connectionId,
      source: entry.source,
      observedAt: entry.latestObservedAt,
      kind: entry.rule.kind,
      value: entry.rule.value,
      tags: [entry.rule.tag],
      confidence,
      scope: "agent_private",
    });
  }

  if (allowed.has("availability_pattern") && args.calendarBusy !== undefined) {
    candidates.push(
      ...summarizeAvailabilitySuggestions({
        connectionId: args.connectionId,
        busy: args.calendarBusy,
        windowStart: args.windowStart,
        windowEnd: args.windowEnd,
        timezone: args.timezone,
        nowMs: args.nowMs,
      }),
    );
  }

  // Final defense-in-depth validation matching Network's ProfileSuggestions.propose().
  return candidates
    .filter(
      (suggestion) =>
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
    )
    .slice(0, 10);
}
