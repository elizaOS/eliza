import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { svcSign, svcVerify } from "@elizaos/plugin-network/svc-auth";
import { Hono } from "hono";
import type { NetworkGoogleOwnerCredential } from "../_google-bridge";
import {
  CALENDAR_OWNER_PROOF_PATH,
  CALENDAR_SCHEDULING_PATH,
  CALENDAR_SCHEDULING_PURPOSE,
  CALENDAR_SOURCE,
  clipAndMergeBusyIntervals,
  createCalendarSchedulingApp,
} from "./route";

const TURN_SECRET = "network-turn-secret-0123456789abcdefgh";
const CALENDAR_SECRET = "network-calendar-secret-9876543210zyxw";
const NOW = Date.UTC(2026, 11, 21, 18, 0, 0);
const USER_ID = "11111111-1111-4111-8111-111111111111";
const ORG_ID = "22222222-2222-4222-8222-222222222222";
const PERSON_ID = "33333333-3333-4333-8333-333333333333";
const CONNECTION_ID = "44444444-4444-4444-8444-444444444444";
const NONCE = "77777777-7777-4777-8777-777777777777";
const PHONE = "+14155550188";

const sha256 = (raw: string) => createHash("sha256").update(raw).digest("hex");

function calendarCredential(
  overrides: Partial<NetworkGoogleOwnerCredential> = {},
): NetworkGoogleOwnerCredential {
  return {
    connectionId: CONNECTION_ID,
    userId: USER_ID,
    organizationId: ORG_ID,
    phoneNumber: PHONE,
    scopes: ["https://www.googleapis.com/auth/calendar.freebusy"],
    linkedAt: new Date(NOW - 86_400_000),
    tokenExpiresAt: new Date(NOW + 3_600_000),
    ...overrides,
  };
}

function makeOwnerProofFetch(allow = true): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    expect(new URL(req.url).pathname).toBe(CALENDAR_OWNER_PROOF_PATH);
    const raw = await req.text();
    const verified = await svcVerify(CALENDAR_SECRET, {
      method: "POST",
      path: CALENDAR_OWNER_PROOF_PATH,
      headers: req.headers,
      body: raw,
      nowS: Math.floor(NOW / 1000),
    });
    expect(verified.ok).toBe(true);
    if (!allow || !verified.ok) {
      return new Response(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        {
          status: 403,
        },
      );
    }
    const parsed = JSON.parse(raw) as {
      app: string;
      e164: string;
      connectionId: string;
    };
    expect(parsed.e164).toBe(PHONE);
    expect(parsed.connectionId).toBe(CONNECTION_ID);
    const proofBody = JSON.stringify({
      app: parsed.app,
      personId: PERSON_ID,
      memberId: "m_cal_1",
      purpose: CALENDAR_SCHEDULING_PURPOSE,
      requestSha256: sha256(raw),
      issuedAt: NOW,
      expiresAt: NOW + 30_000,
    });
    const headers = await svcSign(CALENDAR_SECRET, {
      method: "POST",
      path: CALENDAR_OWNER_PROOF_PATH,
      id: `${verified.id}:proof`,
      body: proofBody,
      nowS: Math.floor(NOW / 1000),
    });
    return new Response(proofBody, { status: 200, headers });
  }) as typeof fetch;
}

describe("POST /api/internal/network/calendar-scheduling", () => {
  test("verifies bilateral owner proof and returns signed 8-day clipped anonymous free/busy intervals", async () => {
    const coverage = { start: NOW, end: NOW + 8 * 86_400_000 };
    const app = new Hono().route(
      CALENDAR_SCHEDULING_PATH,
      createCalendarSchedulingApp({
        now: () => NOW,
        listCredentials: async () => [calendarCredential()],
        fetchImpl: makeOwnerProofFetch(true),
        fetchFreeBusy: async () => ({
          calendarId: "primary",
          syncedAt: new Date(NOW).toISOString(),
          busy: [
            // Straddles coverage start -> must be clipped to coverage.start
            {
              start: coverage.start - 1_800_000,
              end: coverage.start + 1_800_000,
            },
            // Overlapping intervals inside coverage -> merged into one anonymous interval
            {
              start: coverage.start + 3_600_000,
              end: coverage.start + 7_200_000,
            },
            {
              start: coverage.start + 5_400_000,
              end: coverage.start + 9_000_000,
            },
            // Straddles coverage end -> must be clipped to coverage.end
            { start: coverage.end - 1_800_000, end: coverage.end + 1_800_000 },
            // Completely outside coverage -> dropped
            { start: coverage.end + 3_600_000, end: coverage.end + 7_200_000 },
          ],
        }),
      }),
    );

    const requestObj = {
      app: "friends",
      personId: PERSON_ID,
      memberId: "m_cal_1",
      purpose: CALENDAR_SCHEDULING_PURPOSE,
      nonce: NONCE,
      coverage,
    };
    const rawBody = JSON.stringify(requestObj);
    const id = `calendar-read:${NONCE}`;
    const headers = await svcSign(CALENDAR_SECRET, {
      method: "POST",
      path: CALENDAR_SCHEDULING_PATH,
      id,
      body: rawBody,
      nowS: Math.floor(NOW / 1000),
    });

    const response = await app.request(
      CALENDAR_SCHEDULING_PATH,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: rawBody,
      },
      {
        SERVICE_TURN_SECRET: TURN_SECRET,
        NETWORK_CALENDAR_FREE_BUSY_SECRET: CALENDAR_SECRET,
        NETWORK_SERVICE_URL: "https://network.invalid",
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const responseText = await response.text();
    const verified = await svcVerify(CALENDAR_SECRET, {
      method: "POST",
      path: CALENDAR_SCHEDULING_PATH,
      headers: response.headers,
      body: responseText,
      nowS: Math.floor(NOW / 1000),
    });
    expect(verified).toEqual({ ok: true, id: `${id}:proof` });

    const reply = JSON.parse(responseText) as Record<string, unknown>;
    expect(Object.keys(reply).sort().join()).toBe(
      "app,expiresAt,grant,issuedAt,memberId,observation,personId,purpose,requestSha256",
    );
    expect(reply).toEqual({
      app: "friends",
      personId: PERSON_ID,
      memberId: "m_cal_1",
      purpose: CALENDAR_SCHEDULING_PURPOSE,
      requestSha256: sha256(rawBody),
      issuedAt: NOW,
      expiresAt: NOW + 29_000,
      grant: {
        app: "friends",
        memberId: "m_cal_1",
        purpose: CALENDAR_SCHEDULING_PURPOSE,
        provider: CALENDAR_SOURCE,
        connectionId: CONNECTION_ID,
        active: true,
        grantedAt: NOW - 86_400_000,
        expiresAt: NOW + 5 * 60_000,
      },
      observation: {
        app: "friends",
        memberId: "m_cal_1",
        purpose: CALENDAR_SCHEDULING_PURPOSE,
        provider: CALENDAR_SOURCE,
        connectionId: CONNECTION_ID,
        observedAt: NOW,
        coverage,
        busy: [
          { start: coverage.start, end: coverage.start + 1_800_000 },
          {
            start: coverage.start + 3_600_000,
            end: coverage.start + 9_000_000,
          },
          { start: coverage.end - 1_800_000, end: coverage.end },
        ],
      },
    });
  });

  test("rejects shared turn secret reuse, oversized coverage (>8 days), owner refusal, and Google errors", async () => {
    let allowOwner = true;
    let googleFails = false;
    let freeBusyCalls = 0;
    const app = new Hono().route(
      CALENDAR_SCHEDULING_PATH,
      createCalendarSchedulingApp({
        now: () => NOW,
        listCredentials: async () => [calendarCredential()],
        fetchImpl: async (input, init) =>
          makeOwnerProofFetch(allowOwner)(input, init),
        fetchFreeBusy: async () => {
          freeBusyCalls += 1;
          if (googleFails) throw new Error("Google incomplete coverage");
          return {
            calendarId: "primary",
            syncedAt: new Date(NOW).toISOString(),
            busy: [],
          };
        },
      }),
    );

    const post = async (
      payload: Record<string, unknown>,
      envOverrides: Record<string, string | undefined> = {},
    ) => {
      const rawBody = JSON.stringify(payload);
      const id = `calendar-read:${String(payload.nonce ?? NONCE)}`;
      const secret =
        envOverrides.NETWORK_CALENDAR_FREE_BUSY_SECRET ?? CALENDAR_SECRET;
      const headers = await svcSign(secret, {
        method: "POST",
        path: CALENDAR_SCHEDULING_PATH,
        id,
        body: rawBody,
        nowS: Math.floor(NOW / 1000),
      });
      return app.request(
        CALENDAR_SCHEDULING_PATH,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: rawBody,
        },
        {
          SERVICE_TURN_SECRET: TURN_SECRET,
          NETWORK_CALENDAR_FREE_BUSY_SECRET: CALENDAR_SECRET,
          NETWORK_SERVICE_URL: "https://network.invalid",
          ...envOverrides,
        },
      );
    };

    const validPayload = {
      app: "friends",
      personId: PERSON_ID,
      memberId: "m_cal_1",
      purpose: CALENDAR_SCHEDULING_PURPOSE,
      nonce: NONCE,
      coverage: { start: NOW, end: NOW + 8 * 86_400_000 },
    };

    // Reusing SERVICE_TURN_SECRET must fail closed (503)
    expect(
      (
        await post(validPayload, {
          NETWORK_CALENDAR_FREE_BUSY_SECRET: TURN_SECRET,
        })
      ).status,
    ).toBe(503);

    // Coverage > 8 days -> 400
    expect(
      (
        await post({
          ...validPayload,
          coverage: { start: NOW, end: NOW + 8 * 86_400_000 + 1 },
        })
      ).status,
    ).toBe(400);

    // Network owner proof denied -> 403 and NEVER calls Google FreeBusy
    allowOwner = false;
    expect((await post(validPayload)).status).toBe(403);
    expect(freeBusyCalls).toBe(0);

    // Google FreeBusy failure -> 503 (never lies and returns busy: [])
    allowOwner = true;
    googleFails = true;
    expect((await post(validPayload)).status).toBe(503);
    expect(freeBusyCalls).toBe(1);
  });

  test("clipAndMergeBusyIntervals handles unsorted and adjacent blocks deterministically", () => {
    expect(
      clipAndMergeBusyIntervals(
        [
          { start: 200, end: 300 },
          { start: 50, end: 150 },
          { start: 150, end: 210 },
        ],
        { start: 100, end: 250 },
      ),
    ).toEqual([{ start: 100, end: 250 }]);
  });
});
