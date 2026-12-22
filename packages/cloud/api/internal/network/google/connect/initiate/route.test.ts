import { describe, expect, test } from "bun:test";
import { svcSign } from "@elizaos/plugin-network/svc-auth";
import { Hono } from "hono";
import {
  createNetworkGoogleConnectInitiateApp,
  NETWORK_GOOGLE_CONNECT_INITIATE_PATH,
} from "./route";

const TURN_SECRET = "turn-fixture-".repeat(4);
const PERSON_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const ORG_ID = "33333333-3333-4333-8333-333333333333";
const CONNECTION_ID = "44444444-4444-4444-8444-444444444444";
const PHONE = "+14155550199";

async function signedPost(
  app: Hono,
  payload: unknown,
  options: { secret?: string; env?: Record<string, unknown> } = {},
) {
  const body = JSON.stringify(payload);
  const headers = await svcSign(options.secret ?? TURN_SECRET, {
    method: "POST",
    path: NETWORK_GOOGLE_CONNECT_INITIATE_PATH,
    id: `google-connect:${crypto.randomUUID()}`,
    body,
    nowS: Math.floor(Date.now() / 1000),
  });
  return app.request(
    `https://api.eliza.test${NETWORK_GOOGLE_CONNECT_INITIATE_PATH}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    },
    {
      SERVICE_TURN_SECRET: TURN_SECRET,
      ...(options.env ?? {}),
    },
  );
}

describe("POST /api/internal/network/google/connect/initiate", () => {
  test("verifies SERVICE_TURN_SECRET HMAC, resolves verified-phone owner, and delegates to initiateManagedGoogleConnection", async () => {
    let capturedArgs: Record<string, unknown> | undefined;
    const app = new Hono().route(
      NETWORK_GOOGLE_CONNECT_INITIATE_PATH,
      createNetworkGoogleConnectInitiateApp({
        resolveOwner: async (filter) => {
          expect(filter.phoneNumber).toBe(PHONE);
          return {
            userId: USER_ID,
            organizationId: ORG_ID,
            phoneNumber: PHONE,
          };
        },
        listCredentials: async () => [
          {
            connectionId: CONNECTION_ID,
            userId: USER_ID,
            organizationId: ORG_ID,
            phoneNumber: PHONE,
            scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
            linkedAt: new Date("2026-12-20T00:00:00Z"),
            tokenExpiresAt: null,
          },
        ],
        initiateConnection: async (args) => {
          capturedArgs = args as unknown as Record<string, unknown>;
          return {
            provider: "google",
            side: "owner",
            mode: "cloud_managed",
            requestedCapabilities: [
              "google.basic_identity",
              "google.gmail.triage",
              "google.calendar.read",
            ],
            redirectUri: args.redirectUrl ?? "/cloud/connectors",
            authUrl:
              "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=state-xyz-123",
            state: "state-xyz-123",
          };
        },
      }),
    );

    const policy = JSON.stringify({
      project: "eliza-app",
      platform: "blooio",
      phoneNumber: PHONE,
      connectorAccountId: "+14155550001",
      messageIdPrefix: "blooio:eliza-app:",
      userId: USER_ID,
      organizationId: ORG_ID,
    });

    const res = await signedPost(
      app,
      {
        side: "owner",
        purpose: "personal_google_context_v1",
        redirectUrl: "https://ntwrk.party/connect?connected=google",
        capabilities: ["google.calendar.read", "google.gmail.triage"],
        personId: PERSON_ID,
        phoneNumber: PHONE,
        app: "friendship",
        syncMode: "continuous_proposals",
      },
      { env: { NETWORK_OWNED_INGRESS_POLICY: policy } },
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json).toEqual({
      ok: true,
      authUrl:
        "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=state-xyz-123",
      url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=state-xyz-123",
      connectionId: CONNECTION_ID,
      state: "state-xyz-123",
    });
    expect(capturedArgs).toMatchObject({
      organizationId: ORG_ID,
      userId: USER_ID,
      side: "owner",
      redirectUrl: "https://ntwrk.party/connect?connected=google",
      allowCustomRedirectUrl: true,
      personalContextPurpose: "personal_google_context_v1",
    });
    expect(capturedArgs?.scopes).toEqual([
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
      "https://www.googleapis.com/auth/calendar.readonly",
      "https://www.googleapis.com/auth/gmail.readonly",
    ]);
  });

  test("rejects bad signature, write/unallowed scopes, open redirects, missing owner, and policy mismatch", async () => {
    let initiateCalls = 0;
    const app = new Hono().route(
      NETWORK_GOOGLE_CONNECT_INITIATE_PATH,
      createNetworkGoogleConnectInitiateApp({
        resolveOwner: async (filter) =>
          filter.phoneNumber === PHONE
            ? { userId: USER_ID, organizationId: ORG_ID, phoneNumber: PHONE }
            : null,
        listCredentials: async () => [],
        initiateConnection: async () => {
          initiateCalls += 1;
          throw new Error("should not be called");
        },
      }),
    );

    // Wrong HMAC signature -> 401
    const badSig = await signedPost(
      app,
      { personId: PERSON_ID, phoneNumber: PHONE },
      { secret: "wrong-".repeat(8) },
    );
    expect(badSig.status).toBe(401);

    // Write scope requested -> 400 (never allowed on Network 1-tap connect)
    const writeScope = await signedPost(app, {
      personId: PERSON_ID,
      phoneNumber: PHONE,
      scopes: ["https://www.googleapis.com/auth/gmail.send"],
    });
    expect(writeScope.status).toBe(400);

    // Open redirect to untrusted domain -> 400
    const badRedirect = await signedPost(app, {
      personId: PERSON_ID,
      phoneNumber: PHONE,
      redirectUrl: "https://evil.example/phish",
    });
    expect(badRedirect.status).toBe(400);

    // Unknown phone -> 404 (never provisions)
    const unknownOwner = await signedPost(app, {
      personId: PERSON_ID,
      phoneNumber: "+14155550999",
    });
    expect(unknownOwner.status).toBe(404);

    // Policy mismatch -> 403
    const policyMismatch = await signedPost(
      app,
      { personId: PERSON_ID, phoneNumber: PHONE },
      {
        env: {
          NETWORK_OWNED_INGRESS_POLICY: JSON.stringify({
            project: "eliza-app",
            platform: "blooio",
            phoneNumber: "+14155550111",
            connectorAccountId: "+14155550001",
            messageIdPrefix: "blooio:eliza-app:",
            userId: USER_ID,
            organizationId: ORG_ID,
          }),
        },
      },
    );
    expect(policyMismatch.status).toBe(403);
    expect(initiateCalls).toBe(0);
  });

  test("allows staging Pages /connect doors ONLY in staging/dev/test and fails closed when ENVIRONMENT is production or omitted", async () => {
    const app = new Hono().route(
      NETWORK_GOOGLE_CONNECT_INITIATE_PATH,
      createNetworkGoogleConnectInitiateApp({
        resolveOwner: async () => ({
          userId: USER_ID,
          organizationId: ORG_ID,
          phoneNumber: PHONE,
        }),
        listCredentials: async () => [],
        initiateConnection: async (args) => ({
          provider: "google",
          side: "owner",
          mode: "cloud_managed",
          requestedCapabilities: [
            "google.basic_identity",
            "google.calendar.read",
            "google.gmail.triage",
          ],
          redirectUri: args.redirectUrl ?? "/cloud/connectors",
          authUrl:
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=state-staging-1",
          state: "state-staging-1",
        }),
      }),
    );

    const payload = {
      personId: PERSON_ID,
      phoneNumber: PHONE,
      redirectUrl:
        "https://ntwrk-party-staging.pages.dev/connect?connected=google",
    };

    // Allowed in explicit staging environment
    const stagingRes = await signedPost(app, payload, {
      env: { ENVIRONMENT: "staging" },
    });
    expect(stagingRes.status).toBe(200);

    // Non-/connect path on staging Pages door MUST be rejected
    const badPathRes = await signedPost(
      app,
      {
        ...payload,
        redirectUrl: "https://ntwrk-party-staging.pages.dev/other",
      },
      { env: { ENVIRONMENT: "staging" } },
    );
    expect(badPathRes.status).toBe(400);

    // Rejected in production AND when ENVIRONMENT is omitted (fail closed)
    const prodRes = await signedPost(app, payload, {
      env: { ENVIRONMENT: "production" },
    });
    expect(prodRes.status).toBe(400);

    const omittedEnvRes = await signedPost(app, payload);
    expect(omittedEnvRes.status).toBe(400);
  });

  test("accepts any verified owner under explicit all-wildcard open public NETWORK_OWNED_INGRESS_POLICY", async () => {
    const app = new Hono().route(
      NETWORK_GOOGLE_CONNECT_INITIATE_PATH,
      createNetworkGoogleConnectInitiateApp({
        resolveOwner: async () => ({
          userId: USER_ID,
          organizationId: ORG_ID,
          phoneNumber: "+14155550888",
        }),
        listCredentials: async () => [],
        initiateConnection: async (args) => ({
          provider: "google",
          side: "owner",
          mode: "cloud_managed",
          requestedCapabilities: [
            "google.basic_identity",
            "google.calendar.read",
            "google.gmail.triage",
          ],
          redirectUri: args.redirectUrl ?? "/cloud/connectors",
          authUrl:
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=state-open-1",
          state: "state-open-1",
        }),
      }),
    );

    const openPolicy = JSON.stringify({
      phoneNumber: "*",
      project: "eliza-app",
      platform: "blooio",
      connectorAccountId: "+18087881821",
      messageIdPrefix: "blooio:eliza-app:",
      userId: "*",
      organizationId: "*",
    });
    const res = await signedPost(
      app,
      {
        personId: PERSON_ID,
        phoneNumber: "+14155550888",
        redirectUrl: "https://ntwrk.party/connect?connected=google",
      },
      { env: { NETWORK_OWNED_INGRESS_POLICY: openPolicy } },
    );
    expect(res.status).toBe(200);
  });
});
