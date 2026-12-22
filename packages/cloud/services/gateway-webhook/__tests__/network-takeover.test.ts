/**
 * The Network takeover at the gateway (thenetwork repo:
 * docs/design/eliza-conversation-layer.md). A direct Network message goes to
 * the Network service's signed /internal/turn first; handled turns are
 * answered with no agent call, open turns reach the Cloud agent route with
 * the service's member context, and a service outage reopens the webhook.
 * Integration: real handler, real HTTP to a fake service that verifies the
 * shared signature, a fake Cloud, and the mock Redis consent ledger.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { NetworkServiceClient } from "@elizaos/plugin-network/client";
import type {
  TurnRequest,
  TurnResponse,
} from "@elizaos/plugin-network/contract";
import { svcSign, svcVerify } from "@elizaos/plugin-network/svc-auth";
import { blooioAdapter } from "../src/adapters/blooio";
import {
  type ChatEvent,
  type PlatformAdapter,
  PlatformDeliveryError,
} from "../src/adapters/types";
import {
  deliverInternalMessage,
  readInternalDeliveryReceipt,
} from "../src/internal-delivery";
import {
  networkTakeoverDecision,
  redisNetworkConsentLedger,
} from "../src/network-compliance";
import { createRedis, type GatewayRedis } from "../src/redis";
import { handleWebhook } from "../src/webhook-handler";

// Restore this fixture's process settings before the next gateway suite.
const savedEnvironment = Object.fromEntries(
  [
    "ELIZA_APP_BLOOIO_API_KEY",
    "ELIZA_APP_BLOOIO_PHONE_NUMBER",
    "MOCK_REDIS",
    "NETWORK_OWNED_INGRESS_POLICY",
    "NETWORK_PERSONAL_CONTINUITY_ENABLED",
    "NETWORK_SERVICE_URL",
    "NETWORK_SHARED_PROJECT",
    "NETWORK_TAKEOVER",
    "NETWORK_TAKEOVER_ALLOWLIST",
    "NETWORK_TWILIO_ACCOUNT_SID",
    "NETWORK_TWILIO_AUTH_TOKEN",
    "NETWORK_TWILIO_PHONE_NUMBER",
    "SERVICE_TURN_SECRET",
  ].map((name) => [name, process.env[name]]),
);

process.env.MOCK_REDIS = "1";
process.env.NETWORK_TWILIO_ACCOUNT_SID = "ACnetwork";
process.env.NETWORK_TWILIO_AUTH_TOKEN = "network-token";
process.env.NETWORK_TWILIO_PHONE_NUMBER = "+14155550000";

const SECRET = "takeover-test-secret-0123456789abcdef";

let redis: GatewayRedis;
let service: ReturnType<typeof Bun.serve>;
let cloud: ReturnType<typeof Bun.serve>;
const turns: Array<{ req: TurnRequest; verified: boolean }> = [];
const turnBodies: string[] = [];
let duringCloudTurn:
  | ((body: Record<string, unknown>) => Promise<Response | undefined>)
  | undefined;
let rejectNextReply = false;
const acknowledgements: Array<Record<string, unknown>> = [];
const cloudBodies: Array<Record<string, unknown>> = [];
const sent: Array<{ to: string; text: string }> = [];
let respond: (req: TurnRequest) => TurnResponse | Response;
let recordedHistory = true;

const fakeTwilio: PlatformAdapter = {
  platform: "twilio",
  verifyWebhook: async () => true,
  extractEvent: async (rawBody) => JSON.parse(rawBody) as ChatEvent,
  sendReply: async () => undefined,
  sendReplyWithReceipt: async (_config, event, text) => {
    if (rejectNextReply) {
      rejectNextReply = false;
      throw new PlatformDeliveryError(
        "controlled rejection",
        "failed",
        "REJECTED",
        false,
      );
    }
    sent.push({ to: event.senderId, text });
    return { providerMessageIds: [`SMout${sent.length}`] };
  },
  sendTypingIndicator: async () => undefined,
};

const fakeBlooio: PlatformAdapter = {
  ...fakeTwilio,
  platform: "blooio",
  getDedupeScope: blooioAdapter.getDedupeScope,
  sendTypingIndicator: async () => undefined,
};

function deps() {
  return {
    redis,
    cloudBaseUrl: cloud.url.origin,
    getAuthHeader: () => ({ Authorization: "Bearer gateway" }),
    reacquireAuthHeader: async () => ({ Authorization: "Bearer gateway" }),
    networkService: new NetworkServiceClient({
      baseUrl: service.url.origin,
      secret: SECRET,
    }),
  };
}

let sequence = 0;
/** Sends one webhook and waits until processing ends: the terminal dedupe state, or null when the webhook was reopened. */
async function inbound(
  text: string,
  from: string,
  chatType?: string,
  options: {
    project?: string;
    messageId?: string;
    replyToMessageId?: string;
    adapter?: PlatformAdapter;
    configuredService?: boolean;
    receivingNumber?: string;
    protocol?: string;
  } = {},
): Promise<string | null> {
  sequence += 1;
  const messageId = options.messageId ?? `SMtk${sequence}`;
  const project = options.project ?? "network";
  const adapter = options.adapter ?? fakeTwilio;
  const event: ChatEvent = {
    platform: adapter.platform,
    messageId,
    chatId: from,
    senderId: from,
    text,
    ...(options.receivingNumber
      ? { receivingNumber: options.receivingNumber }
      : {}),
    ...(chatType ? { chatType } : {}),
    ...(options.replyToMessageId
      ? { replyToMessageId: options.replyToMessageId }
      : {}),
    ...(options.protocol ? { protocol: options.protocol } : {}),
    rawPayload: {},
  };
  const response = await handleWebhook(
    new Request("https://gateway.test/webhook/network/twilio", {
      method: "POST",
      body: JSON.stringify(event),
    }),
    adapter,
    {
      ...deps(),
      ...(options.configuredService ? { networkService: undefined } : {}),
    },
    project,
  );
  expect(response.status).toBe(200);
  const scope = adapter.getDedupeScope?.(
    { fromNumber: process.env.ELIZA_APP_BLOOIO_PHONE_NUMBER },
    event,
    project,
  );
  const key = scope
    ? `webhook:${adapter.platform}:${scope}:message:${messageId}`
    : `webhook:${adapter.platform}:${messageId}`;
  for (let attempt = 0; attempt < 400; attempt++) {
    const state = await redis.get<string>(key);
    if (state !== "processing") return state === null ? null : String(state);
    await Bun.sleep(5);
  }
  throw new Error(`webhook ${messageId} did not settle`);
}

beforeAll(() => {
  process.env.SERVICE_TURN_SECRET = SECRET;
  redis = createRedis();
  service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const body = await request.text();
      const url = new URL(request.url);
      const v = await svcVerify(SECRET, {
        method: request.method,
        path: url.pathname,
        headers: request.headers,
        body,
      });
      if (!v.ok) return Response.json({ error: v.reason }, { status: 401 });
      if (url.pathname === "/internal/turn-receipt") {
        acknowledgements.push(JSON.parse(body));
        return Response.json({ ok: true, replayed: false });
      }
      const req = JSON.parse(body) as TurnRequest;
      turnBodies.push(body);
      turns.push({ req, verified: v.id === req.messageId });
      const out = respond(req);
      return out instanceof Response
        ? out
        : Response.json(
            out.outcome === "handled"
              ? {
                  ...out,
                  replyIds: out.replies.map(
                    (_, i) => `${req.messageId}:reply:${i}`,
                  ),
                }
              : out,
          );
    },
  });
  cloud = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const rawBody = await request.text();
      const body = JSON.parse(rawBody) as Record<string, unknown>;
      if (
        new URL(request.url).pathname === "/api/eliza-app/identity-link/confirm"
      ) {
        cloudBodies.push(body);
        return Response.json({ success: true, data: { status: "linked" } });
      }
      if (body.networkHandled) {
        const verified = await svcVerify(SECRET, {
          method: "POST",
          path: new URL(request.url).pathname,
          headers: request.headers,
          body: rawBody,
        });
        expect(verified.ok).toBe(true);
        cloudBodies.push(body);
        const handled = body.networkHandled as {
          response: { replies: string[] };
        };
        if (handled.response.replies.length)
          sent.push({
            to: String(body.phoneNumber),
            text: handled.response.replies.join("\n\n"),
          });
        return Response.json({
          success: true,
          data: {
            delivery: {
              ok: true,
              providerMessageIds: handled.response.replies.length
                ? ["cloud-owned-receipt"]
                : [],
              history: recordedHistory && handled.response.replies.length > 0,
            },
          },
        });
      }
      if (body.networkTurn) {
        const verified = await svcVerify(SECRET, {
          method: "POST",
          path: new URL(request.url).pathname,
          headers: request.headers,
          body: rawBody,
        });
        expect(verified.ok).toBe(true);
      }
      cloudBodies.push(body);
      const override = await duringCloudTurn?.(body);
      if (override) return override;
      return Response.json({
        success: true,
        data: { reply: `agent reply to: ${String(body.message)}` },
      });
    },
  });
});

afterAll(() => {
  service.stop(true);
  cloud.stop(true);
  for (const [name, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(() => {
  process.env.SERVICE_TURN_SECRET = SECRET;
  delete process.env.NETWORK_PERSONAL_CONTINUITY_ENABLED;
  delete process.env.NETWORK_OWNED_INGRESS_POLICY;
  delete process.env.NETWORK_SHARED_PROJECT;
  delete process.env.NETWORK_TAKEOVER_ALLOWLIST;
  process.env.NETWORK_TAKEOVER = "1";
  turnBodies.length = 0;
  duringCloudTurn = undefined;
  rejectNextReply = false;
  turns.length = 0;
  acknowledgements.length = 0;
  cloudBodies.length = 0;
  sent.length = 0;
  recordedHistory = true;
});

describe("Network takeover: the service owns the turn", () => {
  test("a handled turn uses the signed Cloud owner and acknowledges accepted history without inference", async () => {
    const phone = "+14155550701";
    respond = () => ({
      outcome: "handled",
      replyIds: [],
      delivery: "collected",
      replyKind: "reply",
      accountEligible: true,
      replies: [
        "Welcome to The Network.",
        "What are you looking for: friends, dating, or work?",
      ],
      app: "ntwrk",
      memberId: "ntwrk_m1",
      reason: "joined",
    });
    expect(await inbound("hi", phone)).toBe("delivered");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.verified).toBe(true);
    expect(turns[0]?.req).toMatchObject({
      messageId: "SMtk1",
      channel: "twilio",
      from: phone,
      text: "hi",
    });
    expect(cloudBodies).toHaveLength(1);
    expect(cloudBodies[0]).toMatchObject({
      phoneNumber: phone,
      networkHandled: {
        response: { delivery: "collected", accountEligible: true },
      },
    });
    expect(acknowledgements).toMatchObject([
      {
        outcome: "accepted",
        providerMessageIds: ["cloud-owned-receipt"],
        historyRecorded: true,
      },
    ]);
    expect(sent).toEqual([
      {
        to: phone,
        text: "Welcome to The Network.\n\nWhat are you looking for: friends, dating, or work?",
      },
    ]);
  });

  test("STOP handled by the service is mirrored into the gateway's send-time fence", async () => {
    const phone = "+14155550702";
    respond = () => ({
      outcome: "handled",
      replyIds: [],
      delivery: "collected",
      replyKind: "reply",
      accountEligible: true,
      replies: [
        "You're unsubscribed and won't get more messages from any app on this number. Reply START to resume The Network.",
      ],
      app: "ntwrk",
      memberId: "ntwrk_m2",
      reason: "stop",
      consent: {
        state: "opted_out",
        scope: "all",
        app: null,
        at: 1791540000000,
      },
    });
    expect(await inbound("STOP", phone)).toBe("delivered");
    const entry = await redisNetworkConsentLedger(redis).current(
      "network",
      phone,
    );
    expect(entry?.state).toBe("opted_out");
    expect(entry?.source).toBe("service:stop");
    expect(sent).toHaveLength(1);
  });

  test("an app-scoped leave does not stop the shared line", async () => {
    const phone = "+14155550703";
    respond = () => ({
      outcome: "handled",
      replyIds: [],
      delivery: "collected",
      replyKind: "reply",
      accountEligible: true,
      replies: ["You've left slop."],
      app: "slop",
      memberId: "slop_m3",
      reason: "left",
      consent: {
        state: "opted_out",
        scope: "app",
        app: "slop",
        at: 1791540000001,
      },
    });
    expect(await inbound("leave slop", phone)).toBe("delivered");
    expect(
      await redisNetworkConsentLedger(redis).current("network", phone),
    ).toBeNull();
  });

  test("an open turn reaches the agent with the service's member context", async () => {
    const phone = "+14155550704";
    respond = (req) => ({
      outcome: "open",
      channel: req.channel,
      app: "slop",
      memberId: "slop_m4",
      context: {
        firstName: "Ada",
        city: "nyc",
        state: "open",
        stateFrom: null,
        stateUntil: null,
        facets: ["climbs"],
        activeItems: [
          {
            id: "opp_1",
            kind: "intro",
            summary: `intro waiting (${req.messageId})`,
          },
        ],
        singlePlayer: false,
      },
    });
    expect(await inbound("what's a good first date spot?", phone)).toBe(
      "delivered",
    );
    expect(cloudBodies).toHaveLength(1);
    expect(cloudBodies[0]).toMatchObject({
      project: "network",
      phoneNumber: phone,
      networkTurn: {
        app: "slop",
        memberId: "slop_m4",
        messageId: "SMtk4",
        context: { firstName: "Ada" },
      },
    });
    expect(sent).toEqual([
      { to: phone, text: "agent reply to: what's a good first date spot?" },
    ]);
  });

  test("STOP from a sender the service ignores is still recorded and confirmed", async () => {
    const phone = "+14155550790";
    respond = () => ({ outcome: "ignored", reason: "unknown_sender" });
    expect(await inbound("STOP", phone)).toBe("delivered");
    const entry = await redisNetworkConsentLedger(redis).current(
      "network",
      phone,
    );
    expect(entry?.state).toBe("opted_out");
    expect(entry?.source).toBe("keyword:STOP");
    expect(cloudBodies).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe(phone);
  });

  test("a service outage reopens the webhook: nothing is sent and the agent is not called", async () => {
    respond = () => new Response("down", { status: 503 });
    expect(await inbound("hello?", "+14155550705")).toBeNull();
    expect(turns).toHaveLength(1);
    expect(cloudBodies).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("group messages keep the gateway's own keyword path and never call the service", async () => {
    respond = () => {
      throw new Error("service must not be called for a group");
    };
    await inbound("STOP", "+14155550706", "group");
    expect(turns).toEqual([]);
  });

  test("NETWORK_TAKEOVER_ALLOWLIST limits the service path to listed senders", async () => {
    process.env.NETWORK_TAKEOVER_ALLOWLIST = "+14155550707";
    try {
      respond = () => ({
        outcome: "handled",
        replyIds: [],
        delivery: "collected",
        replyKind: "reply",
        accountEligible: true,
        replies: ["hi from the service"],
        app: "ntwrk",
        memberId: "m7",
        reason: "joined",
      });
      await inbound("hello", "+14155550708");
      expect(turns).toEqual([]);
      await inbound("hello", "+14155550707");
      expect(turns).toHaveLength(1);
      expect(sent.at(-1)).toEqual({
        to: "+14155550707",
        text: "hi from the service",
      });
    } finally {
      delete process.env.NETWORK_TAKEOVER_ALLOWLIST;
    }
  });
  test("canonical account-free onboarding acknowledges provider acceptance without inventing history", async () => {
    recordedHistory = false;
    respond = () => ({
      outcome: "handled",
      replies: ["Reply with your first name and age."],
      replyIds: [],
      delivery: "collected",
      replyKind: "reply",
      accountEligible: false,
      app: "ntwrk",
      memberId: null,
      reason: "onboarding_asked",
    });
    expect(await inbound("hi", "+14155550719")).toBe("delivered");
    expect(acknowledgements[0]).toMatchObject({
      outcome: "accepted",
      providerMessageIds: ["cloud-owned-receipt"],
      historyRecorded: false,
    });
    expect(cloudBodies).toHaveLength(1);
    expect(sent).toHaveLength(1);
    // A normal member reply cannot borrow the account-free onboarding receipt.
    respond = () => ({
      outcome: "handled",
      replies: ["Member reply"],
      replyIds: [],
      delivery: "collected",
      replyKind: "reply",
      accountEligible: false,
      app: "ntwrk",
      memberId: "member",
      reason: "handled",
    });
    await inbound("another question", "+14155550719");
    expect(acknowledgements[1]).toMatchObject({
      outcome: "rejected",
      providerMessageIds: [],
      historyRecorded: false,
    });
  });
});

function admitOwnedShared(phone: string, connectorAccountId: string): void {
  process.env.NETWORK_PERSONAL_CONTINUITY_ENABLED = "true";
  process.env.NETWORK_OWNED_INGRESS_POLICY = JSON.stringify({
    phoneNumber: phone,
    project: "eliza-app",
    platform: "blooio",
    connectorAccountId,
    messageIdPrefix: "blooio:eliza-app:",
    userId: "00000000-0000-4000-8000-000000000001",
    organizationId: "00000000-0000-4000-8000-000000000002",
  });
}

describe("Network admission on the existing Shared project", () => {
  test("owned allowlisted Shared ingress retains its canonical envelope and dedupes the open turn", async () => {
    const phone = "+14155550730";
    process.env.NETWORK_SHARED_PROJECT = "eliza-app";
    process.env.NETWORK_TAKEOVER_ALLOWLIST = phone;
    admitOwnedShared(phone, "+14155550030");
    process.env.ELIZA_APP_BLOOIO_PHONE_NUMBER = "+14155550030";
    process.env.ELIZA_APP_BLOOIO_API_KEY = "owned-test-key";
    respond = (req) => ({
      outcome: "open",
      channel: req.channel,
      app: "slop",
      memberId: "slop_owned",
      context: {
        firstName: "Ada",
        city: "nyc",
        state: "open",
        stateFrom: null,
        stateUntil: null,
        facets: [],
        activeItems: [],
        singlePlayer: true,
      },
    });
    expect(
      await inbound("hello", phone, "private", {
        project: "eliza-app",
        messageId: "owned-replay",
        replyToMessageId: "msg_older_invitation",
        adapter: fakeBlooio,
      }),
    ).toBe("delivered");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.req.replyToMessageId).toBe("msg_older_invitation");
    expect(cloudBodies[0]).toMatchObject({
      project: "eliza-app",
      connectorAccountId: "+14155550030",
      messageId: "blooio:eliza-app:owned-replay",
      networkTurn: { memberId: "slop_owned" },
    });
    expect(
      await inbound("hello", phone, "private", {
        project: "eliza-app",
        messageId: "owned-replay",
        replyToMessageId: "msg_older_invitation",
        adapter: fakeBlooio,
      }),
    ).toBe("delivered");
    expect(turns).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });
});

describe("Shared Network admission and consent boundaries", () => {
  const phone = "+14155550740";
  const options = { project: "eliza-app", adapter: fakeBlooio };
  beforeEach(async () => {
    await redis.del(`network-consent:eliza-app:${phone}`);
    await redis.del(`network-consent:eliza-app:app:slop:${phone}`);
    process.env.NETWORK_SHARED_PROJECT = "eliza-app";
    process.env.NETWORK_TAKEOVER_ALLOWLIST = phone;
    admitOwnedShared(phone, "+14155550040");
    process.env.ELIZA_APP_BLOOIO_PHONE_NUMBER = "+14155550040";
    process.env.ELIZA_APP_BLOOIO_API_KEY = "owned-test-key";
    respond = (req) => ({
      outcome: "open",
      channel: req.channel,
      app: "slop",
      memberId: "slop_owned",
      context: {
        firstName: "Ada",
        city: "nyc",
        state: "open",
        stateFrom: null,
        stateUntil: null,
        facets: [],
        activeItems: [],
        singlePlayer: true,
      },
    });
  });
  for (const invalid of [
    "connector",
    "wrong-receiving-line",
    "prefix",
    "platform",
    "empty-message-id",
    "continuity",
    "missing-policy",
    "partial-policy",
    "short-secret",
    "array-user-id",
    "array-organization-id",
  ] as const) {
    test(`refuses owned Shared ${invalid} before Network intake or Cloud inference`, async () => {
      const policy = JSON.parse(
        process.env.NETWORK_OWNED_INGRESS_POLICY ?? "{}",
      );
      if (invalid === "connector") policy.connectorAccountId = "+14155550999";
      if (invalid === "prefix") policy.messageIdPrefix = "blooio:other:";
      if (invalid === "platform") {
        policy.platform = "twilio";
        policy.messageIdPrefix = "twilio:eliza-app:";
      }
      if (invalid === "partial-policy") delete policy.organizationId;
      if (invalid === "array-user-id") policy.userId = [policy.userId];
      if (invalid === "array-organization-id")
        policy.organizationId = [policy.organizationId];
      process.env.NETWORK_OWNED_INGRESS_POLICY = JSON.stringify(policy);
      if (invalid === "missing-policy")
        delete process.env.NETWORK_OWNED_INGRESS_POLICY;
      if (invalid === "continuity")
        process.env.NETWORK_PERSONAL_CONTINUITY_ENABLED = "1";
      if (invalid === "short-secret") process.env.SERVICE_TURN_SECRET = "short";
      expect(
        await inbound("hello", phone, "private", {
          ...options,
          ...(invalid === "wrong-receiving-line"
            ? { receivingNumber: "+14155550999" }
            : {}),
          messageId: invalid === "empty-message-id" ? "" : `scope-${invalid}`,
        }),
      ).toBeNull();
      expect(turns).toHaveLength(0);
      expect(cloudBodies).toHaveLength(0);
      expect(sent).toHaveLength(0);
    });
  }
  test("an owned Shared identity-link challenge is confirmed before intake", async () => {
    expect(await inbound("LINK-ABCD2345", phone, "private", options)).toBe(
      "delivered",
    );
    expect(turns).toHaveLength(0);
    expect(cloudBodies).toHaveLength(1);
    expect(cloudBodies[0]).toMatchObject({
      code: "LINK-ABCD2345",
      platform: "blooio",
      platformId: phone,
    });
    expect(sent).toHaveLength(1);
  });
  for (const protocol of ["imessage", "sms", "rcs", "unknown"] as const) {
    test(`signed Shared open and handled envelopes retain ${protocol} transport`, async () => {
      expect(
        await inbound("hello", phone, "private", { ...options, protocol }),
      ).toBe("delivered");
      expect(turns[0]?.req.transport).toBe(protocol);
      expect(cloudBodies[0]?.transport).toBe(protocol);
      respond = () => ({
        outcome: "handled",
        delivery: "collected",
        replyKind: "reply",
        accountEligible: true,
        app: "slop",
        memberId: "slop_owned",
        reason: "profile_intake",
        replies: ["Saved."],
        replyIds: [],
      });
      expect(
        await inbound("profile", phone, "private", {
          ...options,
          protocol,
          replyToMessageId: "msg_current_question",
        }),
      ).toBe("delivered");
      expect(turns[0]?.req.replyToMessageId).toBeUndefined();
      expect(turns[1]?.req.transport).toBe(protocol);
      expect(turns[1]?.req.replyToMessageId).toBe("msg_current_question");
      expect(cloudBodies[1]).not.toHaveProperty(
        "networkHandled.request.replyToMessageId",
      );
      expect(cloudBodies[1]?.transport).toBe(protocol);
      expect(cloudBodies[1]).toMatchObject({
        networkHandled: { request: { transport: protocol } },
      });
    });
  }
  test("a handled silent read carries no provider or assistant history receipt", async () => {
    respond = () => ({
      outcome: "handled",
      replyIds: [],
      replies: [],
      delivery: "collected",
      replyKind: "reply",
      accountEligible: true,
      reason: "join_asked",
      app: "ntwrk",
      memberId: null,
    });
    expect(await inbound("Any matches?", phone, "private", options)).toBe(
      "delivered",
    );
    expect(sent).toHaveLength(0);
    expect(acknowledgements).toMatchObject([
      {
        outcome: "accepted",
        replyIds: [],
        providerMessageIds: [],
        historyRecorded: false,
      },
    ]);
  });
  test("a Network question binds the original bubble, connector and recipient to one signed delivery", async () => {
    const original = globalThis.fetch;
    const calls: unknown[] = [];
    const target = {
      platform: "blooio",
      project: "eliza-app",
      app: "ntwrk",
      connectorAccountId: "+14155550040",
      phoneNumber: phone,
      idempotencyKey: "network:personal:owned-thread-test",
      networkReplyTo: "nF76d-2iPr0Tyc8T9MElK",
      text: "New introductions are paused here.",
    };
    async function deliver(patch = {}, signed = true, recovery = false) {
      const path = recovery ? "/internal/deliver/receipt" : "/internal/deliver";
      const body = JSON.stringify({ ...target, ...patch });
      const headers = signed
        ? await svcSign(SECRET, {
            method: "POST",
            path,
            body,
            id: target.idempotencyKey,
          })
        : {};
      const req = new Request(`https://gateway.test${path}`, {
        method: "POST",
        body,
        headers,
      });
      return recovery
        ? readInternalDeliveryReceipt(req, { redis })
        : deliverInternalMessage(req, { redis });
    }
    globalThis.fetch = (async (input, init) => {
      const req = new Request(input, init);
      if (req.url !== "https://api.blooio.com/v4/messages")
        throw new Error("No external call is allowed");
      calls.push(await req.json());
      return Response.json({ id: "controlled-acceptance" });
    }) as typeof fetch;
    try {
      expect((await deliver({}, false)).status).toBe(403);
      expect((await deliver({ phoneNumber: "+14155550097" })).status).toBe(403);
      expect(
        (await deliver({ connectorAccountId: "+14155550098" })).status,
      ).toBe(403);
      expect((await deliver({ chatId: "chat_different" })).status).toBe(400);
      expect((await deliver({ networkReplyTo: "../other" })).status).toBe(400);
      expect(calls).toHaveLength(0);
      const first = await deliver();
      expect(first.status, await first.clone().text()).toBe(200);
      expect((await deliver()).status).toBe(200);
      expect((await deliver({}, true, true)).status).toBe(200);
      expect(
        (await deliver({ networkReplyTo: "another_question" })).status,
      ).not.toBe(200);
      expect(calls).toEqual([
        {
          from: target.connectorAccountId,
          to: phone,
          text: target.text,
          reply_to: target.networkReplyTo,
          typing_indicator: true,
        },
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });
  test("Shared STOP blocks later sends through an outage without granting START or duplicating the confirmation", async () => {
    respond = () => Response.json({ error: "unavailable" }, { status: 503 });
    const event = { ...options, messageId: "shared-stop-outage" };
    expect(await inbound("STOP", phone, "private", event)).toBeNull();
    const ledger = redisNetworkConsentLedger(redis);
    const stopped = await ledger.current("eliza-app", phone);
    expect(stopped).toMatchObject({
      state: "opted_out",
      providerMessageId: event.messageId,
    });
    if (!stopped) throw new Error("Missing STOP receipt");
    expect(Date.parse(stopped.at)).toBe(turns[0].req.receivedAt);
    expect(sent).toHaveLength(0);
    await inbound("START", phone, "private", options);
    expect(await ledger.current("eliza-app", phone)).toEqual(stopped);
    expect(sent).toHaveLength(0);
    expect(cloudBodies).toHaveLength(0);

    respond = (req) => ({
      outcome: "handled",
      delivery: "collected",
      replyKind: "compliance",
      accountEligible: true,
      app: "ntwrk",
      memberId: "owned_member",
      reason: "stop",
      replies: ["Stopped."],
      replyIds: [],
      consent: {
        scope: "all",
        app: null,
        state: "opted_out",
        at: req.receivedAt,
      },
    });
    expect(await inbound("STOP", phone, "private", event)).toBe("delivered");
    expect(await inbound("STOP", phone, "private", event)).toBe("delivered");
    expect(turnBodies[0]).toBe(turnBodies.at(-1));
    expect(acknowledgements).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });
  test("handled STOP belongs to the canonical Cloud owner once and projects Shared consent", async () => {
    respond = () => ({
      outcome: "handled",
      delivery: "collected",
      replyKind: "compliance",
      accountEligible: true,
      app: "ntwrk",
      memberId: "owned_member",
      reason: "stop",
      replies: ["Stopped."],
      replyIds: [],
      consent: { scope: "all", app: null, state: "opted_out", at: Date.now() },
    });
    expect(
      await inbound("STOP", phone, "private", {
        ...options,
        messageId: "shared-stop",
        replyToMessageId: "msg_earlier",
      }),
    ).toBe("delivered");
    expect(turns[0]?.req.replyToMessageId).toBeUndefined();
    expect(cloudBodies[0]).toMatchObject({
      project: "eliza-app",
      messageId: "blooio:eliza-app:shared-stop",
      connectorAccountId: "+14155550040",
      networkHandled: { request: { messageId: "shared-stop" } },
    });
    expect(acknowledgements).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(
      await redisNetworkConsentLedger(redis).current("eliza-app", phone),
    ).toMatchObject({ state: "opted_out" });
    expect(
      await inbound("STOP", phone, "private", {
        ...options,
        messageId: "shared-stop",
        replyToMessageId: "msg_earlier",
      }),
    ).toBe("delivered");
    expect(sent).toHaveLength(1);
  });
  test("ignored Shared STOP still uses the local consent fallback and never calls Cloud", async () => {
    respond = () => ({ outcome: "ignored", reason: "unknown" });
    await inbound("STOP", phone, "private", options);
    expect(cloudBodies).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(
      await redisNetworkConsentLedger(redis).current("eliza-app", phone),
    ).toMatchObject({ state: "opted_out" });
  });
  test("disabled, unconfigured, unlisted and group traffic never gains a signed Network capability", async () => {
    const cases = [
      () => {
        process.env.NETWORK_TAKEOVER = "0";
      },
      () => {
        process.env.NETWORK_TAKEOVER_ALLOWLIST = "";
      },
      () => {
        process.env.NETWORK_TAKEOVER_ALLOWLIST = "+14155550999";
      },
      () => {
        process.env.NETWORK_SHARED_PROJECT = "other";
      },
    ];
    const reasons = [
      "disabled",
      "empty_allowlist",
      "sender_not_selected",
      "project_mismatch",
    ];
    for (const [i, configure] of cases.entries()) {
      process.env.NETWORK_TAKEOVER = "1";
      process.env.NETWORK_TAKEOVER_ALLOWLIST = phone;
      process.env.NETWORK_SHARED_PROJECT = "eliza-app";
      configure();
      expect(
        networkTakeoverDecision("eliza-app", {
          platform: "blooio",
          senderId: phone,
          chatType: "private",
        }),
      ).toBe(reasons[i]);
      await inbound("hello", phone, "private", options);
    }
    process.env.NETWORK_SHARED_PROJECT = "eliza-app";
    process.env.NETWORK_TAKEOVER_ALLOWLIST = phone;
    duringCloudTurn = async () =>
      Response.json({ success: true, data: { reply: "", responded: false } });
    await inbound("hello group", phone, "group", options);
    expect(turns).toHaveLength(0);
    expect(cloudBodies).toHaveLength(5);
    for (const body of cloudBodies) expect(body.networkTurn).toBeUndefined();
  });
  test("enabled Shared takeover without service authority fails closed before ordinary inference", async () => {
    delete process.env.NETWORK_SERVICE_URL;
    expect(
      await inbound("hello", phone, "private", {
        ...options,
        configuredService: true,
      }),
    ).toBe("delivered");
    expect(cloudBodies).toHaveLength(0);
    // Upstream sends its existing truthful failure notice; no ordinary inference.
    expect(sent).toHaveLength(1);
  });
  test("an idempotent retry retains the exact signed service request and first ingress time", async () => {
    const open = respond;
    rejectNextReply = true;
    respond = () => Response.json({ error: "unavailable" }, { status: 503 });
    expect(
      await inbound("hello retry", phone, "private", {
        ...options,
        messageId: "fixed-turn",
      }),
    ).toBeNull();
    await Bun.sleep(10);
    respond = open;
    expect(
      await inbound("hello retry", phone, "private", {
        ...options,
        messageId: "fixed-turn",
      }),
    ).toBe("delivered");
    expect(turnBodies).toHaveLength(2);
    expect(turnBodies[1]).toBe(turnBodies[0]);
    expect(turns.every((turn) => turn.verified)).toBe(true);
    expect(sent).toHaveLength(1);
  });

  test("a concurrent STOP suppresses the existing terminal failure notice", async () => {
    duringCloudTurn = async () => {
      await redisNetworkConsentLedger(redis).record({
        project: "eliza-app",
        channel: "blooio",
        address: phone,
        state: "opted_out",
        source: "service:stop",
        at: new Date().toISOString(),
      });
      return Response.json(
        { error: "terminal" },
        { status: 503, headers: { "X-Eliza-Retryable": "false" } },
      );
    };
    expect(await inbound("hello failing", phone, "private", options)).toBe(
      "delivered",
    );
    expect(sent).toHaveLength(0);
    // Preserve upstream Blooio retry policy; all attempts precede the refused notice.
    expect(cloudBodies).toHaveLength(3);
  });
  test("an ignored admitted Shared turn still honors a concurrent channel STOP without member context", async () => {
    respond = () => ({ outcome: "ignored", reason: "unknown" });
    duringCloudTurn = async (body) => {
      expect(body.networkTurn).toBeUndefined();
      await redisNetworkConsentLedger(redis).record({
        project: "eliza-app",
        channel: "blooio",
        address: phone,
        state: "opted_out",
        source: "service:stop",
        at: new Date().toISOString(),
      });
    };
    expect(
      await inbound("ordinary ignored text", phone, "private", options),
    ).toBe("delivered");
    expect(sent).toHaveLength(0);
  });

  test("sanitizes replyToMessageId so oversized, blank, or control-char values are omitted instead of 400ing", async () => {
    const { sanitizeReplyToMessageId, turnRequestFor } = await import(
      "../src/network-service"
    );
    expect(sanitizeReplyToMessageId("  msg_ok_123  ")).toBe("msg_ok_123");
    expect(sanitizeReplyToMessageId("")).toBeUndefined();
    expect(sanitizeReplyToMessageId("   ")).toBeUndefined();
    expect(sanitizeReplyToMessageId("x".repeat(513))).toBeUndefined();
    expect(sanitizeReplyToMessageId("x".repeat(512))).toBe("x".repeat(512));
    expect(sanitizeReplyToMessageId("msg_1\r\nforged")).toBeUndefined();
    expect(sanitizeReplyToMessageId("msg_1\u0000bad")).toBeUndefined();
    expect(sanitizeReplyToMessageId("msg_1\tbad")).toBeUndefined();

    const baseEvent: ChatEvent = {
      platform: "blooio",
      messageId: "msg_clean_1",
      chatId: "chat_clean_1",
      chatType: "private",
      senderId: phone,
      text: "hello",
      protocol: "imessage",
      gatewayReceivedAtMs: Date.now(),
      rawPayload: {},
    };
    expect(
      turnRequestFor({ ...baseEvent, replyToMessageId: "  msg_parent  " })
        .replyToMessageId,
    ).toBe("msg_parent");
    expect(
      turnRequestFor({ ...baseEvent, replyToMessageId: "bad\nparent" })
        .replyToMessageId,
    ).toBeUndefined();
    expect(
      turnRequestFor({ ...baseEvent, replyToMessageId: "a".repeat(513) })
        .replyToMessageId,
    ).toBeUndefined();
  });

  test("outage STOP fence falls back to Date.now() when ingress timestamps are missing or invalid", async () => {
    respond = () => Response.json({ error: "unavailable" }, { status: 503 });
    const before = Date.now();
    const missingTsEvent: ChatEvent = {
      platform: "blooio",
      messageId: "shared-stop-outage-no-ts",
      chatId: "chat_stop_no_ts",
      chatType: "private",
      senderId: phone,
      receivingNumber: "+14155550040",
      text: "STOP",
      protocol: "imessage",
      gatewayReceivedAtMs: Number.NaN,
      providerSentAtMs: undefined,
      rawPayload: {},
    };
    const noTsAdapter: PlatformAdapter = {
      platform: "blooio",
      verifyWebhook: async () => true,
      extractEvent: async () => missingTsEvent,
      sendReply: async () => undefined,
      sendReplyWithReceipt: async () => ({ providerMessageIds: ["never"] }),
      sendTypingIndicator: async () => undefined,
    };
    await handleWebhook(
      new Request("https://gateway.test/webhook/eliza-app/blooio", {
        method: "POST",
        body: JSON.stringify(missingTsEvent),
      }),
      noTsAdapter,
      deps(),
      "eliza-app",
    );
    await Bun.sleep(150);
    const after = Date.now();
    const stopped = await redisNetworkConsentLedger(redis).current(
      "eliza-app",
      phone,
    );
    expect(stopped).toMatchObject({
      state: "opted_out",
      providerMessageId: "shared-stop-outage-no-ts",
    });
    const stoppedAt = Date.parse(stopped?.at ?? "");
    expect(stoppedAt).toBeGreaterThanOrEqual(before - 1000);
    expect(stoppedAt).toBeLessThanOrEqual(after + 1000);
  });

  test("explicit wildcard NETWORK_TAKEOVER_ALLOWLIST='*' + open NETWORK_OWNED_INGRESS_POLICY routes any valid E.164 direct sender", async () => {
    const connectorAccountId = "+18087881821";
    process.env.NETWORK_SHARED_PROJECT = "eliza-app";
    process.env.NETWORK_TAKEOVER = "1";
    process.env.NETWORK_TAKEOVER_ALLOWLIST = "*";
    process.env.NETWORK_PERSONAL_CONTINUITY_ENABLED = "true";
    process.env.NETWORK_OWNED_INGRESS_POLICY = JSON.stringify({
      phoneNumber: "*",
      project: "eliza-app",
      platform: "blooio",
      connectorAccountId,
      messageIdPrefix: "blooio:eliza-app:",
      userId: "*",
      organizationId: "*",
    });
    process.env.ELIZA_APP_BLOOIO_PHONE_NUMBER = connectorAccountId;
    process.env.ELIZA_APP_BLOOIO_API_KEY = "open-public-test-key";

    // Non-E.164 sender still rejected even with "*"
    expect(
      networkTakeoverDecision("eliza-app", {
        platform: "blooio",
        senderId: "not-e164",
        chatType: "private",
      }),
    ).toBe("sender_not_selected");

    // Any arbitrary valid E.164 direct sender is selected and hits /internal/turn
    const arbitrarySender = "+13105550199";
    expect(
      networkTakeoverDecision("eliza-app", {
        platform: "blooio",
        senderId: arbitrarySender,
        chatType: "private",
      }),
    ).toBe("selected");

    respond = () => ({
      outcome: "handled",
      replies: ["Welcome to The Network!"],
      replyIds: ["open-welcome-1"],
      delivery: "collected",
      replyKind: "reply",
      accountEligible: false,
      reason: "onboarding_asked",
      app: "ntwrk",
      memberId: null,
    });

    expect(
      await inbound("join ntwrk", arbitrarySender, "private", {
        project: "eliza-app",
        messageId: "open-public-sender-1",
        adapter: fakeBlooio,
      }),
    ).toBe("delivered");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.verified).toBe(true);
    expect(turns[0]?.req.from).toBe(arbitrarySender);
  });
});

describe("identity-link codes on per-agent routes", () => {
  test("a link code on a tenant-keyed per-agent route is not confirmed", async () => {
    const agentId = "00000000-0000-4000-8000-0000000000a1";
    // A per-agent connector is verified with the tenant's own secrets, so the
    // sender id it reports is not attested by the platform.
    await redis.set(
      `webhook-config:twilio:agent:${agentId}`,
      JSON.stringify({
        agentId,
        accountSid: "ACtenant",
        authToken: "tenant-token",
        phoneNumber: "+14155550001",
      }),
    );
    const event: ChatEvent = {
      platform: "twilio",
      messageId: "SMagent-link",
      chatId: "+14155550123",
      senderId: "+14155550123",
      text: "LINK-ABCD2345",
      rawPayload: {},
    };
    const response = await handleWebhook(
      new Request(`https://gateway.test/webhook/app/twilio/${agentId}`, {
        method: "POST",
        body: JSON.stringify(event),
      }),
      fakeTwilio,
      deps(),
      "app",
      agentId,
    );
    expect(response.status).toBe(200);
    await Bun.sleep(300);

    expect(cloudBodies.some((body) => body.code === "LINK-ABCD2345")).toBe(
      false,
    );
  });
});
