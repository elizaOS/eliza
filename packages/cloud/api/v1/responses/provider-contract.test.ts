/** Real Responses+chat routes and OpenAI SDK; authority/billing are controlled ports. */
import {
  afterAll,
  beforeAll,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  INFERENCE_AUTH_CONTEXT_VERSION,
  type InferenceAuthContext,
} from "@elizaos/cloud-shared/lib/services/inference-auth-cache";
import { startInferenceRedis } from "../../__tests__/helpers/inference-redis";

setDefaultTimeout(120_000);
process.env.DATABASE_URL = "pglite://memory";
process.env.NODE_ENV = "test";
const admission = await import(
  "@elizaos/cloud-shared/lib/services/organization-inference-admission"
);
const billing = await import("@elizaos/cloud-shared/lib/services/ai-billing");
const ledger = await import(
  "@elizaos/cloud-shared/lib/services/ai-billing-settled"
);
const wireRequests: Record<string, unknown>[] = [];
const defaultProviderMessage = {
  role: "assistant",
  content: "  exact output \n",
};
let providerMessage: Record<string, unknown> = defaultProviderMessage;
let providerFinishReason = "stop";
const ledgerInputs: Parameters<
  typeof ledger.recordSettledInferenceBilling
>[0][] = [];
let authCalls = 0;
let admissions = 0;
let normalSettlements = 0;
let unknownSettlements = 0;
const actualCost = 0.000031;
const credential = `eliza_responses_provider_${randomUUID()}`;
let redis: Awaited<ReturnType<typeof startInferenceRedis>>;
const realFetch = globalThis.fetch;
const originalEnvironment = new Map<string, string | undefined>();
function bindEnvironment(values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    originalEnvironment.set(key, process.env[key]);
    process.env[key] = value;
  }
}
let holdDispatch: (() => Promise<void>) | undefined;
let holdProvider: ((signal: AbortSignal) => Promise<Response>) | undefined;
const spies: Array<{ mockRestore(): void }> = [];
async function providerFetch(input: RequestInfo | URL, init?: RequestInit) {
  if (String(input) !== "https://provider.invalid/v1/chat/completions")
    return realFetch(input, init);
  const body = JSON.parse(String(init?.body));
  wireRequests.push(body);
  if (holdProvider) {
    const signal = init?.signal;
    if (!signal) throw new Error("SDK fetch omitted the request signal");
    return holdProvider(signal);
  }
  if (body.stream) {
    const chunk = {
      id: "provider-original",
      object: "chat.completion.chunk",
      created: 123,
      model: "test",
    };
    return new Response(
      [
        `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { content: "stream output" }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: providerFinishReason }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  }
  return Response.json({
    id: "provider-original",
    object: "chat.completion",
    created: 123,
    model: "test",
    choices: [
      {
        index: 0,
        message: providerMessage,
        finish_reason: providerFinishReason,
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  });
}
beforeAll(async () => {
  redis = await startInferenceRedis(async (name) => {
    if (name === "EVAL_RO") {
      authCalls++;
      await holdDispatch?.();
    }
  });
  const stage = "responses-provider-contract";
  bindEnvironment({
    ...redis.bindings,
    ENVIRONMENT: stage,
    OPENAI_API_KEY: "controlled-openai-key",
    OPENAI_BASE_URL: "https://provider.invalid/v1",
  });
  globalThis.fetch = providerFetch as typeof fetch;
  const hash = (input: string) =>
    createHash("sha256").update(input).digest("hex");
  const prefix = `inference:readonly:v1:${hash(stage)}:`;
  const key =
    prefix +
    "credential:" +
    hash(JSON.stringify(["", credential, "", "", "openai-api"]));
  const now = Date.now();
  const ctx: InferenceAuthContext = {
    v: INFERENCE_AUTH_CONTEXT_VERSION,
    cachedAt: now,
    userId: randomUUID(),
    orgId: randomUUID(),
    apiKeyId: randomUUID(),
    keyHash: hash(credential),
    appScopeId: null,
    admission: {
      authority: {
        generation: "1",
        source: "legacy",
        sourceSubscriptionId: null,
        sourceRevision: null,
        projectionRevision: null,
        catalogVersion: null,
        effectiveFrom: "2020-01-01T00:00:00.000Z",
        effectiveUntil: null,
      },
      subscriptionFunded: false,
      balance: { balanceUsd: 10, balanceAt: now, balanceRevision: "1" },
      rateLimits: {
        completionsRpm: 1000,
        embeddingsRpm: 60,
        standardRpm: 60,
        strictRpm: 15,
      },
      billingHold: false,
    },
  };
  await redis.client.set(
    key,
    JSON.stringify({
      kind: "authorized",
      ctx,
      payer: { kind: "organization" },
      expiresAt: now + 3600000,
    }),
  );
  await redis.client.set(`${key}:refresh`, "another-refresh-in-progress");
  await redis.client.set(
    prefix +
      "price:" +
      hash(JSON.stringify(["chat", "test", "openai", "openai"])),
    JSON.stringify({ input: 0.00001, output: 0.00002 }),
  );
  spies.push(
    spyOn(admission, "admitOrganizationInference").mockImplementation(
      async () => {
        admissions++;
        // Controlled port models the admission owner's shared first-settlement receipt.
        let settled = false;
        return {
          mode: "durable_object_debit",

          settle: async (cost: number) => {
            if (settled) return null;
            settled = true;
            if (cost === actualCost) normalSettlements++;
            else if (cost > 0) unknownSettlements++;
            return null;
          },
          settleUnknown: async () => {
            if (settled) return null;
            settled = true;
            unknownSettlements++;
            return null;
          },
        } as Awaited<ReturnType<typeof admission.admitOrganizationInference>>;
      },
    ),
  );
  spies.push(
    spyOn(billing, "billUsage").mockResolvedValue({
      inputTokens: 3,
      outputTokens: 2,
      totalTokens: 5,
      totalCost: actualCost,
    } as Awaited<ReturnType<typeof billing.billUsage>>),
  );
  spies.push(
    spyOn(ledger, "recordSettledInferenceBilling").mockImplementation(
      async (input) => {
        ledgerInputs.push(input);
        return {
          usageRecord: null,
          record: {} as Awaited<
            ReturnType<typeof ledger.recordSettledInferenceBilling>
          >["record"],
        };
      },
    ),
  );
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  await redis?.close();
  for (const [key, value] of originalEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const spy of spies) spy.mockRestore();
});

test("all system messages and media reach the actual SDK wire in order", async () => {
  const { default: app } = await import("./route");
  const tasks: Promise<unknown>[] = [];
  const input = [
    { role: "system", content: " second instruction \n" },
    {
      role: "user",
      content: [
        { type: "input_text", text: "before" },
        { type: "input_image", image_url: "https://images.test/image.png" },
        { type: "input_text", text: "after" },
      ],
    },
    { role: "developer", content: " third instruction \n" },
  ];
  const response = await app.fetch(
    new Request("https://cloud.test/", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${credential}`,
      },
      body: JSON.stringify({
        model: "openai/test",
        instructions: " first instruction \n",
        input,
      }),
    }),
    {},
    {
      waitUntil(task) {
        tasks.push(task);
      },
      passThroughOnException() {},
      props: {},
    },
  );
  const body = (await response.json()) as { output_text: string };
  await Promise.all(tasks);
  expect(response.status).toBe(200);
  expect(authCalls).toBe(1);
  expect(admissions).toBe(1);
  expect(wireRequests).toHaveLength(1);
  expect(wireRequests[0]?.messages).toEqual([
    { role: "system", content: " first instruction \n" },
    { role: "system", content: " second instruction \n" },
    {
      role: "user",
      content: [
        { type: "text", text: "before" },
        {
          type: "image_url",
          image_url: { url: "https://images.test/image.png" },
        },
        { type: "text", text: "after" },
      ],
    },
    { role: "system", content: " third instruction \n" },
  ]);
  expect(body.output_text).toBe("  exact output \n");
});

test("distinct requests keep distinct response identities within one clock tick", async () => {
  const { handleChatCompletionsPOST } = await import(
    "../chat/completions/route"
  );
  const instant = Date.now();
  const frozenClock = spyOn(Date, "now").mockReturnValue(instant);
  try {
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const response = await handleChatCompletionsPOST(
        new Request("https://cloud.test/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${credential}`,
          },
          body: JSON.stringify({
            model: "openai/test",
            messages: [{ role: "user", content: "hello" }],
          }),
        }),
      );
      expect(response.status).toBe(200);
      ids.push(((await response.json()) as { id: string }).id);
    }
    expect(ids[0]).not.toBe(ids[1]);
  } finally {
    frozenClock.mockRestore();
  }
});

test("streaming retains instructions and a stable unique identity per request", async () => {
  const { handleChatCompletionsPOST } = await import(
    "../chat/completions/route"
  );
  const instant = Date.now();
  const frozenClock = spyOn(Date, "now").mockReturnValue(instant);
  const requestIds: string[] = [];
  const messages = [
    { role: "system", content: "first" },
    { role: "user", content: "hello" },
    { role: "system", content: "second" },
  ];
  try {
    for (let i = 0; i < 2; i++) {
      const response = await handleChatCompletionsPOST(
        new Request("https://cloud.test/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${credential}`,
          },
          body: JSON.stringify({
            model: "openai/test",
            stream: true,
            messages,
          }),
        }),
      );
      expect(response.status).toBe(200);
      const chunks = (await response.text())
        .split("\n")
        .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
        .map((line) => JSON.parse(line.slice(6)) as { id: string });
      expect(chunks.length).toBeGreaterThan(1);
      expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(1);
      requestIds.push(chunks[0]!.id);
      expect(wireRequests.at(-1)?.messages).toEqual(messages);
    }
    expect(requestIds[0]).not.toBe(requestIds[1]);
  } finally {
    frozenClock.mockRestore();
  }
});

test("a real SDK refusal keeps its text, status and recorded content", async () => {
  const { default: app } = await import("./route");
  const tasks: Promise<unknown>[] = [];
  providerMessage = {
    role: "assistant",
    content: null,
    refusal: " Original refusal text \n",
  };
  try {
    const response = await app.fetch(
      new Request("https://cloud.test/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${credential}`,
        },
        body: JSON.stringify({ model: "openai/test", input: "hello" }),
      }),
      {},
      {
        props: {},
        waitUntil(task) {
          tasks.push(task);
        },
        passThroughOnException() {},
      },
    );
    const body = (await response.json()) as {
      status: string;
      output: Array<{ content: unknown[] }>;
      incomplete_details: unknown;
      output_text: string;
    };
    await Promise.all(tasks);
    expect(response.status).toBe(200);
    expect(body.status).toBe("completed");
    expect(body.incomplete_details).toBeNull();
    expect(body.output_text).toBe("");
    expect(body.output[0]?.content).toEqual([
      { type: "refusal", refusal: " Original refusal text \n" },
    ]);
    expect(ledgerInputs.at(-1)?.analytics?.content).toBe(
      " Original refusal text \n",
    );
  } finally {
    providerMessage = defaultProviderMessage;
  }
});

test("unknown provider finish reason fails without a fabricated completion", async () => {
  const { default: app } = await import("./route");
  const tasks: Promise<unknown>[] = [];
  providerFinishReason = "provider_error";
  const normalBefore = normalSettlements;
  const unknownBefore = unknownSettlements;
  try {
    const response = await app.fetch(
      new Request("https://cloud.test/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${credential}`,
        },
        body: JSON.stringify({ model: "openai/test", input: "hello" }),
      }),
      {},
      {
        props: {},
        waitUntil(task) {
          tasks.push(task);
        },
        passThroughOnException() {},
      },
    );
    const body = (await response.json()) as { status?: string };
    await Promise.all(tasks);
    expect(response.status).toBe(503);
    expect(body.status).toBeUndefined();
    expect(normalSettlements).toBe(normalBefore);
    expect(unknownSettlements).toBe(unknownBefore + 1);
  } finally {
    providerFinishReason = "stop";
  }
});

test("unknown streaming finish reason emits failure instead of a successful stop", async () => {
  const { handleChatCompletionsPOST } = await import(
    "../chat/completions/route"
  );
  const background: Promise<unknown>[] = [];
  providerFinishReason = "provider_error";
  const normalBefore = normalSettlements;
  const unknownBefore = unknownSettlements;
  try {
    const response = await handleChatCompletionsPOST(
      new Request("https://cloud.test/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${credential}`,
        },
        body: JSON.stringify({
          model: "openai/test",
          stream: true,
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
      {
        executionCtx: {
          waitUntil(task) {
            background.push(task);
          },
        },
      },
    );
    const frames = (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map(
        (line) =>
          JSON.parse(line.slice(6)) as {
            error?: unknown;
            choices?: Array<{ finish_reason: string }>;
          },
      );
    expect(frames.some((frame) => frame.error !== undefined)).toBe(true);
    expect(
      frames
        .flatMap((frame) => frame.choices ?? [])
        .some((choice) => choice.finish_reason === "stop"),
    ).toBe(false);
    await Promise.all(background);
    expect(normalSettlements).toBe(normalBefore);
    expect(unknownSettlements).toBe(unknownBefore + 1);
  } finally {
    providerFinishReason = "stop";
  }
});

test("malformed provider refusal fails without coercing or discarding it", async () => {
  const { handleChatCompletionsPOST } = await import(
    "../chat/completions/route"
  );
  providerMessage = {
    role: "assistant",
    content: null,
    refusal: { unexpected: "data" },
  };
  try {
    const response = await handleChatCompletionsPOST(
      new Request("https://cloud.test/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${credential}`,
        },
        body: JSON.stringify({
          model: "openai/test",
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
    );
    expect(response.status).toBeGreaterThanOrEqual(500);
  } finally {
    providerMessage = defaultProviderMessage;
  }
});

test("an empty provider refusal cannot turn billed empty output into success", async () => {
  const { default: app } = await import("./route");
  const tasks: Promise<unknown>[] = [];
  providerMessage = { role: "assistant", content: null, refusal: "" };
  try {
    const response = await app.fetch(
      new Request("https://cloud.test/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${credential}`,
        },
        body: JSON.stringify({ model: "openai/test", input: "hello" }),
      }),
      {},
      {
        props: {},
        waitUntil(task) {
          tasks.push(task);
        },
        passThroughOnException() {},
      },
    );
    const body = (await response.json()) as {
      status: string;
      incomplete_details: unknown;
    };
    await Promise.all(tasks);
    expect(response.status).toBe(200);
    expect(body.status).toBe("incomplete");
    expect(body.incomplete_details).toEqual({ reason: "max_output_tokens" });
  } finally {
    providerMessage = defaultProviderMessage;
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

for (const phase of ["account lookup", "provider fetch"] as const) {
  test(`Responses forwards cancellation during ${phase}`, async () => {
    const { default: app } = await import("./route");
    const abort = new AbortController();
    const entered = deferred();
    const release = deferred();
    const tasks: Promise<unknown>[] = [];
    const wireBefore = wireRequests.length;
    const normalBefore = normalSettlements;
    const unknownBefore = unknownSettlements;
    let providerSignal: AbortSignal | undefined;
    if (phase === "account lookup") {
      holdDispatch = async () => {
        entered.resolve();
        await release.promise;
      };
    } else {
      holdProvider = (signal) => {
        providerSignal = signal;
        const reply = new Promise<never>((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason);
          else {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }
        });
        entered.resolve();
        return reply;
      };
    }
    const pending = Promise.resolve(
      app.fetch(
        new Request("https://cloud.test/", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${credential}`,
          },
          body: JSON.stringify({ model: "openai/test", input: "hello" }),
          signal: abort.signal,
        }),
        {},
        {
          props: {},
          waitUntil(task) {
            tasks.push(task);
          },
          passThroughOnException() {},
        },
      ),
    );
    try {
      await Promise.race([
        entered.promise,
        pending.then((reply) => {
          throw new Error(`Responses returned ${reply.status} before ${phase}`);
        }),
      ]);
      abort.abort();
      release.resolve();
      const response = await pending;
      const body = await response.json();
      await Promise.all(tasks);
      if (phase === "account lookup") {
        expect(response.status).toBe(499);
        expect(body).toMatchObject({
          error: { code: "client_closed_request" },
        });
        expect(wireRequests).toHaveLength(wireBefore);
        expect(normalSettlements).toBe(normalBefore);
        expect(unknownSettlements).toBe(unknownBefore);
      } else {
        expect(response.status).toBe(503);
        expect(body).toMatchObject({ success: false, code: "internal_error" });
        expect(providerSignal?.aborted).toBe(true);
        expect(wireRequests).toHaveLength(wireBefore + 1);
        expect(normalSettlements).toBe(normalBefore);
        expect(unknownSettlements).toBe(unknownBefore + 1);
      }
    } finally {
      abort.abort();
      release.resolve();
      await Promise.allSettled([pending]);
      await Promise.allSettled(tasks);
      holdDispatch = undefined;
      holdProvider = undefined;
    }
  });
}
