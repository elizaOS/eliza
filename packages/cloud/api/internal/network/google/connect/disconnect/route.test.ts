import { describe, expect, test } from "bun:test";
import { AgentGoogleConnectorError } from "@elizaos/cloud-shared/lib/services/agent-google-connector";
import { svcSign } from "@elizaos/plugin-network/svc-auth";
import { Hono } from "hono";
import {
  createNetworkGoogleConnectDisconnectApp,
  NETWORK_GOOGLE_CONNECT_DISCONNECT_PATH,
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
    path: NETWORK_GOOGLE_CONNECT_DISCONNECT_PATH,
    id: `google-disconnect:${crypto.randomUUID()}`,
    body,
    nowS: Math.floor(Date.now() / 1000),
  });
  return app.request(
    `https://api.eliza.test${NETWORK_GOOGLE_CONNECT_DISCONNECT_PATH}`,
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

describe("POST /api/internal/network/google/connect/disconnect", () => {
  test("verifies HMAC signature, resolves owner, and revokes the requested owner Google credential", async () => {
    let disconnected: Record<string, unknown> | undefined;
    const app = new Hono().route(
      NETWORK_GOOGLE_CONNECT_DISCONNECT_PATH,
      createNetworkGoogleConnectDisconnectApp({
        resolveOwner: async (filter) => {
          expect(filter.phoneNumber).toBe(PHONE);
          return {
            userId: USER_ID,
            organizationId: ORG_ID,
            phoneNumber: PHONE,
          };
        },
        disconnectConnection: async (args) => {
          disconnected = args as unknown as Record<string, unknown>;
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
        personId: PERSON_ID,
        phoneNumber: PHONE,
        cloudConnectionId: CONNECTION_ID,
      },
      { env: { NETWORK_OWNED_INGRESS_POLICY: policy } },
    );

    expect(res.status).toBe(200);
    expect((await res.json()) as Record<string, unknown>).toEqual({
      ok: true,
    });
    expect(disconnected).toEqual({
      organizationId: ORG_ID,
      userId: USER_ID,
      side: "owner",
      connectionId: CONNECTION_ID,
    });
  });

  test("rejects bad HMAC, mismatched connection aliases, unknown owner, and foreign connection IDs", async () => {
    const app = new Hono().route(
      NETWORK_GOOGLE_CONNECT_DISCONNECT_PATH,
      createNetworkGoogleConnectDisconnectApp({
        resolveOwner: async (filter) =>
          filter.phoneNumber === PHONE
            ? { userId: USER_ID, organizationId: ORG_ID, phoneNumber: PHONE }
            : null,
        disconnectConnection: async (args) => {
          if (args.connectionId !== CONNECTION_ID) {
            throw new AgentGoogleConnectorError(
              404,
              "Google connection not found.",
            );
          }
        },
      }),
    );

    const badSig = await signedPost(
      app,
      { personId: PERSON_ID, phoneNumber: PHONE },
      { secret: "wrong-".repeat(8) },
    );
    expect(badSig.status).toBe(401);

    const mismatchAlias = await signedPost(app, {
      personId: PERSON_ID,
      phoneNumber: PHONE,
      cloudConnectionId: CONNECTION_ID,
      connectionId: "55555555-5555-4555-8555-555555555555",
    });
    expect(mismatchAlias.status).toBe(400);

    const missingOwner = await signedPost(app, {
      personId: PERSON_ID,
      phoneNumber: "+14155550999",
    });
    expect(missingOwner.status).toBe(404);

    const foreignConn = await signedPost(app, {
      personId: PERSON_ID,
      phoneNumber: PHONE,
      connectionId: "55555555-5555-4555-8555-555555555555",
    });
    expect(foreignConn.status).toBe(404);
  });
});
