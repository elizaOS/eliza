import { describe, expect, test } from "bun:test";
import type {
  ManagedGoogleCalendarEvent,
  ManagedGoogleFreeBusyInterval,
  ManagedGoogleGmailMessage,
} from "@elizaos/cloud-shared/lib/services/agent-google-connector";
import {
  buildNetworkGmailScanQueries,
  dedupeGmailMessages,
  extractPrivacySafeProfileSuggestions,
  isValidNetworkSuggestionValue,
  NETWORK_PROFILE_SIGNAL_RULES,
} from "./_google-bridge";

const CONNECTION_ID = "44444444-4444-4444-8444-444444444444";
const NOW = Date.UTC(2026, 11, 21, 18, 0, 0); // Mon Dec 21 2026 18:00 UTC

function makeGmail(
  overrides: Partial<ManagedGoogleGmailMessage>,
): ManagedGoogleGmailMessage {
  return {
    externalId: `gm-${crypto.randomUUID()}`,
    threadId: "th-1",
    subject: "",
    from: "Sender <noreply@example.com>",
    fromEmail: "noreply@example.com",
    replyTo: null,
    to: ["member@example.com"],
    cc: [],
    snippet: "",
    receivedAt: new Date(NOW - 3_600_000).toISOString(),
    isUnread: false,
    isImportant: false,
    likelyReplyNeeded: false,
    triageScore: 0,
    triageReason: "",
    labels: ["INBOX"],
    htmlLink: null,
    metadata: {},
    ...overrides,
  };
}

function makeEvent(
  overrides: Partial<ManagedGoogleCalendarEvent>,
): ManagedGoogleCalendarEvent {
  return {
    externalId: `ev-${crypto.randomUUID()}`,
    calendarId: "primary",
    title: "Event",
    description: "",
    location: "",
    status: "confirmed",
    startAt: new Date(NOW - 86_400_000).toISOString(),
    endAt: new Date(NOW - 82_800_000).toISOString(),
    isAllDay: false,
    timezone: "UTC",
    htmlLink: null,
    conferenceLink: null,
    etag: null,
    organizer: null,
    attendees: [],
    metadata: {},
    ...overrides,
  };
}

describe("_google-bridge Phase-1 deep profile signal extraction", () => {
  test("expanded taxonomy has >=50 non-sensitive rules all passing privacy & tag validators", () => {
    expect(NETWORK_PROFILE_SIGNAL_RULES.length).toBeGreaterThanOrEqual(50);
    const ids = new Set<string>();
    for (const rule of NETWORK_PROFILE_SIGNAL_RULES) {
      expect(ids.has(rule.id)).toBe(false);
      ids.add(rule.id);
      expect(isValidNetworkSuggestionValue(rule.value)).toBe(true);
      if (rule.routineValue) {
        expect(isValidNetworkSuggestionValue(rule.routineValue)).toBe(true);
      }
      expect(rule.tag).toMatch(/^[a-z][a-z0-9_:-]{0,79}$/u);
    }
  });

  test("builds 3 targeted non-promo Gmail queries and dedupes messages while excluding promotions", () => {
    const queries = buildNetworkGmailScanQueries(1_700_000_000, 1_701_000_000);
    expect(queries).toHaveLength(3);
    for (const q of queries) {
      expect(q.query).toContain("-category:promotions");
      expect(q.query).toContain("-category:spam");
      expect(q.maxResults).toBeLessThanOrEqual(25);
    }
    expect(queries[0]?.query).toContain("partiful");
    expect(queries[0]?.query).toContain("resy");
    expect(queries[0]?.query).toContain("classpass");
    expect(queries[1]?.query).toContain("boarding pass");
    expect(queries[1]?.query).toContain("airbnb");
    expect(queries[2]?.query).toContain("is:important OR in:sent");

    const m1 = makeGmail({ externalId: "dup-1", subject: "Resy table" });
    const promo = makeGmail({
      externalId: "promo-1",
      subject: "50% off climbing gear",
      labels: ["INBOX", "CATEGORY_PROMOTIONS"],
    });
    const deduped = dedupeGmailMessages([[m1, promo], [m1]], 10);
    expect(deduped.map((m) => m.externalId)).toEqual(["dup-1"]);
  });

  test("extracts travel, dining, snippet/display-name signals while leaking ZERO PNRs, addresses, or raw text", () => {
    const windowStart = NOW - 21 * 86_400_000;
    const pnrMarker = ["PNR", "ABC999", "GATE42"].join("_");
    const addrMarker = "742 Evergreen Terrace Apt 9B";
    const suggestions = extractPrivacySafeProfileSuggestions({
      connectionId: CONNECTION_ID,
      windowStart,
      windowEnd: NOW,
      timezone: "UTC",
      allowedKinds: ["interest", "goal", "availability_pattern"],
      nowMs: NOW,
      gmailMessages: [
        makeGmail({
          subject: `Flight confirmation ${pnrMarker}`,
          from: "Delta Air Lines <receipts@delta.example>",
          fromEmail: "receipts@delta.example",
          snippet: `Boarding pass ready at ${addrMarker}`,
          receivedAt: new Date(NOW - 2 * 86_400_000).toISOString(),
        }),
        makeGmail({
          subject: `Check-in reminder for ${addrMarker}`,
          from: "Airbnb <automated@airbnb.example>",
          fromEmail: "automated@airbnb.example",
          snippet: "Your itinerary and check-in code",
          receivedAt: new Date(NOW - 9 * 86_400_000).toISOString(),
        }),
        makeGmail({
          subject: "You're on the list!",
          from: "Resy <no-reply@resy.example>",
          fromEmail: "no-reply@resy.example",
          snippet: "Omakase restaurant reservation confirmed for Friday",
          receivedAt: new Date(NOW - 4 * 86_400_000).toISOString(),
        }),
        makeGmail({
          subject: "Promo climbing blast",
          from: "Store <ads@shop.example>",
          fromEmail: "ads@shop.example",
          snippet: "Bouldering sale",
          labels: ["INBOX", "CATEGORY_PROMOTIONS"],
        }),
      ],
    });

    const serialized = JSON.stringify(suggestions);
    expect(serialized).not.toContain(pnrMarker);
    expect(serialized).not.toContain(addrMarker);
    expect(serialized).not.toContain("Delta");
    expect(serialized).not.toContain("Airbnb");
    expect(suggestions.some((s) => s.value === "Travels frequently")).toBe(
      true,
    );
    expect(suggestions.some((s) => s.tags.includes("travel:frequent"))).toBe(
      true,
    );
    expect(suggestions.some((s) => s.tags.includes("dining"))).toBe(true);
    // Promotion-labeled message must be ignored
    expect(suggestions.some((s) => s.tags.includes("climbing"))).toBe(false);
  });

  test("mines recurring weekly calendar routines, remote work rhythm, open focus days, and group social cadence", () => {
    const windowStart = Date.UTC(2026, 11, 7, 0, 0, 0); // Mon Dec 7 2026 00:00 UTC
    const windowEnd = Date.UTC(2026, 11, 21, 0, 0, 0); // Mon Dec 21 2026 00:00 UTC (14 days)
    const events: ManagedGoogleCalendarEvent[] = [];

    // Recurring weekly climbing on Mon Dec 7 & Mon Dec 14 at 19:00 UTC
    for (const day of [7, 14]) {
      events.push(
        makeEvent({
          title: "Vital Climbing Session SECRET_PARTNER_NAME",
          location: "Brooklyn Climbing Gym",
          startAt: new Date(Date.UTC(2026, 11, day, 19, 0, 0)).toISOString(),
          endAt: new Date(Date.UTC(2026, 11, day, 20, 30, 0)).toISOString(),
        }),
      );
    }

    // Heavy remote video meetings on Mon/Tue/Thu across both weeks (4 meetings each),
    // while Wednesdays (Dec 9, Dec 16) have 0 meetings -> open focus day + remote modality
    for (const day of [7, 8, 10, 14, 15, 17]) {
      for (const hour of [9, 10, 11, 14]) {
        events.push(
          makeEvent({
            title: "Product Sync",
            conferenceLink: "https://meet.google.com/abc-defg-hij",
            startAt: new Date(
              Date.UTC(2026, 11, day, hour, 0, 0),
            ).toISOString(),
            endAt: new Date(Date.UTC(2026, 11, day, hour, 45, 0)).toISOString(),
          }),
        );
      }
    }

    // 3 group social dinners on Fri/Sat evenings
    for (const day of [11, 12, 18]) {
      events.push(
        makeEvent({
          title: "Friday Dinner with Friends",
          location: "West Village",
          startAt: new Date(Date.UTC(2026, 11, day, 20, 0, 0)).toISOString(),
          endAt: new Date(Date.UTC(2026, 11, day, 22, 0, 0)).toISOString(),
          attendees: [
            {
              email: "a@example.com",
              displayName: "A",
              responseStatus: "accepted",
              self: true,
              organizer: true,
              optional: false,
            },
            {
              email: "b@example.com",
              displayName: "B",
              responseStatus: "accepted",
              self: false,
              organizer: false,
              optional: false,
            },
            {
              email: "c@example.com",
              displayName: "C",
              responseStatus: "accepted",
              self: false,
              organizer: false,
              optional: false,
            },
          ],
        }),
      );
    }

    const suggestions = extractPrivacySafeProfileSuggestions({
      connectionId: CONNECTION_ID,
      windowStart,
      windowEnd,
      timezone: "UTC",
      allowedKinds: ["interest", "goal", "availability_pattern"],
      nowMs: windowEnd - 1_000,
      calendarEvents: events,
      calendarBusy: [],
    });

    const serialized = JSON.stringify(suggestions);
    expect(serialized).not.toContain("SECRET_PARTNER_NAME");
    expect(serialized).not.toContain("meet.google.com");
    expect(serialized).not.toContain("a@example.com");

    expect(
      suggestions.some(
        (s) =>
          s.kind === "interest" &&
          s.tags.includes("routine:climbing") &&
          s.value.includes("recurring weekly climbing"),
      ),
    ).toBe(true);
    expect(
      suggestions.some(
        (s) =>
          s.kind === "availability_pattern" && s.tags.includes("work:remote"),
      ),
    ).toBe(true);
    expect(
      suggestions.some(
        (s) =>
          s.kind === "availability_pattern" &&
          s.tags.includes("work:focus_days"),
      ),
    ).toBe(true);
    expect(
      suggestions.some(
        (s) =>
          s.kind === "availability_pattern" &&
          s.tags.includes("lifestyle:group_social"),
      ),
    ).toBe(true);
  });

  test("full-window availability sampling does not misclassify busy days 9-14 as free", () => {
    const windowStart = Date.UTC(2026, 11, 7, 0, 0, 0); // Mon Dec 7
    const windowEnd = Date.UTC(2026, 11, 21, 0, 0, 0); // Mon Dec 21 (14 days)
    // Days 1-7 evenings are FREE, but days 9-14 (Mon Dec 14 - Fri Dec 18) evenings 18-21 UTC are ALL BUSY!
    const busyDays9to14: ManagedGoogleFreeBusyInterval[] = [
      14, 15, 16, 17, 18,
    ].map((day) => ({
      start: Date.UTC(2026, 11, day, 18, 0, 0),
      end: Date.UTC(2026, 11, day, 21, 0, 0),
    }));

    const suggestions = extractPrivacySafeProfileSuggestions({
      connectionId: CONNECTION_ID,
      windowStart,
      windowEnd,
      timezone: "UTC",
      allowedKinds: ["availability_pattern"],
      nowMs: windowEnd - 1_000,
      calendarBusy: busyDays9to14,
    });

    // 50% of weekday evenings are busy (5/10 weekdays), so "Usually free on weekday evenings" (>=70%) MUST NOT fire!
    expect(
      suggestions.some((s) => s.tags.includes("availability:weekday_evenings")),
    ).toBe(false);
  });
});
