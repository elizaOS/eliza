import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { personalSharedAgentId } from "@elizaos/cloud-shared/lib/services/shared-runtime/personal-shared-identity";
import { svcSign, svcVerify } from "@elizaos/plugin-network/svc-auth";
import { Hono } from "hono";
import type { NetworkGoogleOwnerCredential } from "../_google-bridge";
import {
  createProfileReviewSourceApp,
  PROFILE_REVIEW_SOURCE_PATH,
} from "./route";

const SECRET = "profile-review-source-test-secret-0123456789";
const NOW = Date.UTC(2026, 11, 21, 18, 0, 0);
const USER_ID = "11111111-1111-4111-8111-111111111111";
const ORG_ID = "22222222-2222-4222-8222-222222222222";
const PERSON_ID = "33333333-3333-4333-8333-333333333333";
const CONNECTION_ID = "44444444-4444-4444-8444-444444444444";
const BATCH_ID = "55555555-5555-4555-8555-555555555555";
const NONCE = "66666666-6666-4666-8666-666666666666";
const PHONE = "+14155550199";

const sha256 = (raw: string) => createHash("sha256").update(raw).digest("hex");

function activeCredential(
  overrides: Partial<NetworkGoogleOwnerCredential> = {},
): NetworkGoogleOwnerCredential {
  return {
    connectionId: CONNECTION_ID,
    userId: USER_ID,
    organizationId: ORG_ID,
    phoneNumber: PHONE,
    scopes: [
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/calendar.readonly",
    ],
    linkedAt: new Date(NOW - 86_400_000),
    tokenExpiresAt: new Date(NOW + 3_600_000),
    ...overrides,
  };
}

function makeProofRequest() {
  return {
    version: 1,
    review: {
      version: 1,
      channel: "blooio",
      messageId: "msg_source_1",
      app: "ntwrk",
      memberId: "m_1",
      batchId: BATCH_ID,
      action: "collect",
      commandSha256: "a".repeat(64),
      networkAuthority: {
        version: 1,
        routeId: "route-staging",
        generation: "gen-1",
        audience: "network-staging",
        realmId: "realm-1",
      },
      requestNonce: NONCE,
    },
    personId: PERSON_ID,
    consent: {
      connectionId: CONNECTION_ID,
      source: "gmail",
      windowStart: NOW - 7 * 86_400_000,
      windowEnd: NOW,
      timezone: "America/New_York",
      allowedKinds: ["interest", "goal"],
      retainOnDisconnect: false,
    },
  };
}

describe("POST /api/internal/network/profile-review-source", () => {
  test("returns exact 12-key signed ProfileReviewSourceProof for active authorized Google connection", async () => {
    const app = new Hono().route(
      PROFILE_REVIEW_SOURCE_PATH,
      createProfileReviewSourceApp({
        now: () => NOW,
        findCredentialById: async (id) =>
          id === CONNECTION_ID ? activeCredential() : null,
      }),
    );

    const reqObj = makeProofRequest();
    const rawBody = JSON.stringify(reqObj);
    const id = `${reqObj.review.messageId}:suggestions:source:${reqObj.review.requestNonce}`;
    const headers = await svcSign(SECRET, {
      method: "POST",
      path: PROFILE_REVIEW_SOURCE_PATH,
      id,
      body: rawBody,
      nowS: Math.floor(NOW / 1000),
    });

    const response = await app.request(
      PROFILE_REVIEW_SOURCE_PATH,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: rawBody,
      },
      { SERVICE_TURN_SECRET: SECRET },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const responseText = await response.text();
    const verified = await svcVerify(SECRET, {
      method: "POST",
      path: PROFILE_REVIEW_SOURCE_PATH,
      headers: response.headers,
      body: responseText,
      nowS: Math.floor(NOW / 1000),
    });
    expect(verified).toEqual({ ok: true, id: `${id}:proof` });

    const proof = JSON.parse(responseText) as Record<string, unknown>;
    expect(Object.keys(proof).sort().join()).toBe(
      "app,chatId,expiresAt,issuedAt,organizationId,pendingExpiresAt,personId,purpose,requestNonce,requestSha256,userId,version",
    );
    expect(proof).toEqual({
      version: 1,
      purpose: "network-profile-learning-source-v1",
      requestSha256: sha256(rawBody),
      requestNonce: NONCE,
      userId: USER_ID,
      organizationId: ORG_ID,
      personId: PERSON_ID,
      app: "ntwrk",
      chatId: personalSharedAgentId({
        userId: USER_ID,
        organizationId: ORG_ID,
      }),
      issuedAt: NOW,
      expiresAt: NOW + 4_000,
      pendingExpiresAt: NOW + 86_400_000,
    });
  });

  test("rejects revoked connection, missing scope, wrong signature, or policy mismatch", async () => {
    let cred: NetworkGoogleOwnerCredential | null = null;
    const app = new Hono().route(
      PROFILE_REVIEW_SOURCE_PATH,
      createProfileReviewSourceApp({
        now: () => NOW,
        findCredentialById: async () => cred,
      }),
    );

    const reqObj = makeProofRequest();
    const rawBody = JSON.stringify(reqObj);
    const id = `${reqObj.review.messageId}:suggestions:source:${reqObj.review.requestNonce}`;
    const signed = await svcSign(SECRET, {
      method: "POST",
      path: PROFILE_REVIEW_SOURCE_PATH,
      id,
      body: rawBody,
      nowS: Math.floor(NOW / 1000),
    });

    // Missing/revoked credential -> 403
    expect(
      (
        await app.request(
          PROFILE_REVIEW_SOURCE_PATH,
          {
            method: "POST",
            headers: { "content-type": "application/json", ...signed },
            body: rawBody,
          },
          { SERVICE_TURN_SECRET: SECRET },
        )
      ).status,
    ).toBe(403);

    // Calendar-only scope for a Gmail request -> 403
    cred = activeCredential({
      scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
    });
    expect(
      (
        await app.request(
          PROFILE_REVIEW_SOURCE_PATH,
          {
            method: "POST",
            headers: { "content-type": "application/json", ...signed },
            body: rawBody,
          },
          { SERVICE_TURN_SECRET: SECRET },
        )
      ).status,
    ).toBe(403);

    // Bad signature -> 401
    cred = activeCredential();
    const wrongSig = await svcSign("other-secret-012345678901234567890123", {
      method: "POST",
      path: PROFILE_REVIEW_SOURCE_PATH,
      id,
      body: rawBody,
      nowS: Math.floor(NOW / 1000),
    });
    expect(
      (
        await app.request(
          PROFILE_REVIEW_SOURCE_PATH,
          {
            method: "POST",
            headers: { "content-type": "application/json", ...wrongSig },
            body: rawBody,
          },
          { SERVICE_TURN_SECRET: SECRET },
        )
      ).status,
    ).toBe(401);

    // Policy mismatch -> 403
    const mismatchPolicy = JSON.stringify({
      project: "eliza-app",
      platform: "blooio",
      phoneNumber: "+14155550111",
      connectorAccountId: "+14155550001",
      messageIdPrefix: "blooio:eliza-app:",
      userId: USER_ID,
      organizationId: ORG_ID,
    });
    expect(
      (
        await app.request(
          PROFILE_REVIEW_SOURCE_PATH,
          {
            method: "POST",
            headers: { "content-type": "application/json", ...signed },
            body: rawBody,
          },
          {
            SERVICE_TURN_SECRET: SECRET,
            NETWORK_OWNED_INGRESS_POLICY: mismatchPolicy,
          },
        )
      ).status,
    ).toBe(403);
  });

  test("bounded scan mode returns structured privacy-safe suggestions with ZERO raw email bodies or event titles", async () => {
    const rawEmailSecret = "PRIVATE_EMAIL_SUBJECT_BOOKING_999123";
    const rawEventTitle = "PRIVATE_CALENDAR_TITLE_SECRET_CLINIC_777";
    const app = new Hono().route(
      PROFILE_REVIEW_SOURCE_PATH,
      createProfileReviewSourceApp({
        now: () => NOW,
        listCredentials: async () => [activeCredential()],
        fetchGmailSearch: async (args) => {
          expect(args.maxResults).toBeLessThanOrEqual(50);
          return {
            supportsSpamTrash: false,
            syncedAt: new Date(NOW).toISOString(),
            messages: [
              {
                externalId: "gm-1",
                threadId: "th-1",
                subject: `Receipt for Vital Climbing pass ${rawEmailSecret}`,
                from: "Vital Climbing <billing@vitalclimbing.example>",
                fromEmail: "billing@vitalclimbing.example",
                replyTo: null,
                to: ["member@example.com"],
                cc: [],
                snippet: "RAW_BODY_DO_NOT_LEAK_XYZ",
                receivedAt: new Date(NOW - 3_600_000).toISOString(),
                isUnread: false,
                isImportant: false,
                likelyReplyNeeded: false,
                triageScore: 0,
                triageReason: "",
                labels: ["INBOX"],
                htmlLink: null,
                metadata: {},
              },
              {
                externalId: "gm-2",
                threadId: "th-2",
                subject:
                  "Hospital oncology cancer clinic appointment confirmation",
                from: "Clinic <care@hospital.example>",
                fromEmail: "care@hospital.example",
                replyTo: null,
                to: ["member@example.com"],
                cc: [],
                snippet: "Sensitive medical body",
                receivedAt: new Date(NOW - 7_200_000).toISOString(),
                isUnread: false,
                isImportant: false,
                likelyReplyNeeded: false,
                triageScore: 0,
                triageReason: "",
                labels: ["INBOX"],
                htmlLink: null,
                metadata: {},
              },
            ],
          };
        },
        fetchCalendarFeed: async () => ({
          calendarId: "primary",
          syncedAt: new Date(NOW).toISOString(),
          events: [
            {
              externalId: "ev-1",
              calendarId: "primary",
              title: `Founder dinner & hackathon ${rawEventTitle}`,
              description: "Secret description",
              location: "SoHo loft",
              status: "confirmed",
              startAt: new Date(NOW - 86_400_000).toISOString(),
              endAt: new Date(NOW - 82_800_000).toISOString(),
              isAllDay: false,
              timezone: "America/New_York",
              htmlLink: null,
              conferenceLink: null,
              etag: null,
              organizer: null,
              attendees: [],
              metadata: {},
            },
          ],
        }),
        fetchCalendarFreeBusy: async () => ({
          calendarId: "primary",
          syncedAt: new Date(NOW).toISOString(),
          busy: [],
        }),
      }),
    );

    const scanRequest = {
      version: 1,
      action: "scan",
      personId: PERSON_ID,
      app: "ntwrk",
      phoneNumber: PHONE,
      sources: ["gmail", "google_calendar"],
      windowStart: NOW - 7 * 86_400_000,
      windowEnd: NOW,
      timezone: "America/New_York",
      allowedKinds: ["interest", "goal", "availability_pattern"],
      retainOnDisconnect: false,
      requestNonce: NONCE,
    };
    const rawBody = JSON.stringify(scanRequest);
    const id = `profile-scan:${NONCE}`;
    const headers = await svcSign(SECRET, {
      method: "POST",
      path: PROFILE_REVIEW_SOURCE_PATH,
      id,
      body: rawBody,
      nowS: Math.floor(NOW / 1000),
    });

    const response = await app.request(
      PROFILE_REVIEW_SOURCE_PATH,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: rawBody,
      },
      { SERVICE_TURN_SECRET: SECRET },
    );

    expect(response.status).toBe(200);
    const responseText = await response.text();
    const verified = await svcVerify(SECRET, {
      method: "POST",
      path: PROFILE_REVIEW_SOURCE_PATH,
      headers: response.headers,
      body: responseText,
      nowS: Math.floor(NOW / 1000),
    });
    expect(verified).toEqual({ ok: true, id: `${id}:proof` });

    // Privacy assertions: ZERO raw subjects, bodies, snippets, event titles, emails, or medical terms!
    expect(responseText).not.toContain(rawEmailSecret);
    expect(responseText).not.toContain("RAW_BODY_DO_NOT_LEAK_XYZ");
    expect(responseText).not.toContain(rawEventTitle);
    expect(responseText).not.toContain("vitalclimbing.example");
    expect(responseText).not.toContain("cancer");
    expect(responseText).not.toContain("hospital");

    const parsed = JSON.parse(responseText) as {
      purpose: string;
      proposal: {
        suggestions: Array<{
          connectionId: string;
          source: string;
          kind: string;
          value: string;
          tags: string[];
          scope: string;
        }>;
      };
    };
    expect(parsed.purpose).toBe("network-profile-learning-scan-v1");
    expect(parsed.proposal.suggestions.length).toBeGreaterThanOrEqual(3);
    expect(
      parsed.proposal.suggestions.some(
        (s) =>
          s.source === "gmail" &&
          s.kind === "interest" &&
          s.tags.includes("climbing"),
      ),
    ).toBe(true);
    expect(
      parsed.proposal.suggestions.some(
        (s) =>
          s.source === "google_calendar" &&
          s.kind === "goal" &&
          s.tags.includes("founders"),
      ),
    ).toBe(true);
    expect(
      parsed.proposal.suggestions.some(
        (s) =>
          s.source === "google_calendar" && s.kind === "availability_pattern",
      ),
    ).toBe(true);
    expect(
      parsed.proposal.suggestions.every(
        (s) => s.connectionId === CONNECTION_ID && s.scope === "agent_private",
      ),
    ).toBe(true);
  });

  test("chunks FreeBusy across full 21-day window and runs all 3 non-promo Gmail queries", async () => {
    const gmailQueries: string[] = [];
    const freeBusyRanges: Array<{ timeMin: string; timeMax: string }> = [];
    const windowStart = Date.UTC(2026, 10, 30, 0, 0, 0); // Mon Nov 30 2026
    const windowEnd = Date.UTC(2026, 11, 21, 0, 0, 0); // Mon Dec 21 2026 (21 days)

    const app = new Hono().route(
      PROFILE_REVIEW_SOURCE_PATH,
      createProfileReviewSourceApp({
        now: () => windowEnd,
        listCredentials: async () => [activeCredential()],
        fetchGmailSearch: async (args) => {
          gmailQueries.push(args.query);
          return {
            supportsSpamTrash: false,
            syncedAt: new Date(windowEnd).toISOString(),
            messages: [],
          };
        },
        fetchCalendarFeed: async () => ({
          calendarId: "primary",
          syncedAt: new Date(windowEnd).toISOString(),
          events: [],
        }),
        fetchCalendarFreeBusy: async (args) => {
          freeBusyRanges.push({ timeMin: args.timeMin, timeMax: args.timeMax });
          const startMs = Date.parse(args.timeMin);
          const endMs = Date.parse(args.timeMax);
          const busy: Array<{ start: number; end: number }> = [];
          if (startMs >= windowStart + 8 * 86_400_000) {
            for (let t = startMs; t < endMs; t += 86_400_000) {
              busy.push({ start: t + 18 * 3_600_000, end: t + 21 * 3_600_000 });
            }
          }
          return {
            calendarId: "primary",
            syncedAt: new Date(windowEnd).toISOString(),
            busy,
          };
        },
      }),
    );

    const scanRequest = {
      version: 1,
      action: "scan",
      personId: PERSON_ID,
      app: "ntwrk",
      phoneNumber: PHONE,
      sources: ["gmail", "google_calendar"],
      windowStart,
      windowEnd,
      timezone: "UTC",
      allowedKinds: ["interest", "goal", "availability_pattern"],
      retainOnDisconnect: false,
      requestNonce: NONCE,
    };
    const rawBody = JSON.stringify(scanRequest);
    const id = `profile-scan:${NONCE}`;
    const headers = await svcSign(SECRET, {
      method: "POST",
      path: PROFILE_REVIEW_SOURCE_PATH,
      id,
      body: rawBody,
      nowS: Math.floor(windowEnd / 1000),
    });

    const response = await app.request(
      PROFILE_REVIEW_SOURCE_PATH,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: rawBody,
      },
      { SERVICE_TURN_SECRET: SECRET },
    );

    expect(response.status).toBe(200);
    // 21 days / 8-day chunks = 3 contiguous chunks covering the ENTIRE window
    expect(freeBusyRanges).toHaveLength(3);
    expect(freeBusyRanges[0]?.timeMin).toBe(
      new Date(windowStart).toISOString(),
    );
    expect(freeBusyRanges[2]?.timeMax).toBe(new Date(windowEnd).toISOString());
    // 3 targeted non-promo Gmail queries
    expect(gmailQueries).toHaveLength(3);
    expect(gmailQueries.every((q) => q.includes("-category:promotions"))).toBe(
      true,
    );

    const parsed = (await response.json()) as {
      proposal: { suggestions: Array<{ tags: string[] }> };
    };
    // Days 9-21 weekday evenings are busy, so weekday evenings MUST NOT be reported usually free
    expect(
      parsed.proposal.suggestions.some((s) =>
        s.tags.includes("availability:weekday_evenings"),
      ),
    ).toBe(false);
  });
});
