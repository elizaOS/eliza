import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { z } from "zod";
import { startInferenceRedis } from "./helpers/inference-redis";

test("a signed hosted voice owner delivers PCM with one standing read, including under concurrent reconnect", async () => {
  const tail = Promise.withResolvers<void>();
  let locked = false;
  const commands: string[] = [];
  const database: string[] = [];
  const vendors: string[] = [];
  const redis = await startInferenceRedis(async (name) => {
    commands.push(name);
    if (locked && name !== "GET")
      throw Error("Cache write before audio delivery: " + name);
  });
  const standing = {
    expiresAt: null,
    funding: {
      authority: {
        source: "legacy",
        generation: "1",
        sourceSubscriptionId: null,
        sourceRevision: null,
        projectionRevision: null,
        catalogVersion: null,
        effectiveFrom: "2020-01-01T00:00:00Z",
        effectiveUntil: null,
      },
      subscriptionFunded: false,
      balance: { balanceUsd: 10, balanceAt: Date.now(), balanceRevision: "1" },
      rateLimits: {
        completionsRpm: 60,
        embeddingsRpm: 60,
        standardRpm: 60,
        strictRpm: 10,
      },
      billingHold: false,
    },
  };
  const boundaries: [RegExp, string][] = [
    [
      /\/services\/inference-admission-snapshot\.ts$/,
      'export async function loadSpeechRelayStanding(){return (await fetch("https://database.test/standing")).json()}',
    ],
    [
      /\/speech-relay-admission\.ts$/,
      'export function reserveSpeechRelayAdmission(){throw Error("unexpected speech-only hold")}',
    ],
    [/\/db\/client\.ts$/, "export const hasDbCacheContext=()=>false;"],
    [
      /\/services\/credits\.ts$/,
      "export class BillingHoldActiveError extends Error {}",
    ],
    [
      /\/dedicated-agent-proxy\.ts$/,
      'export async function createOwnedDedicatedVoiceConversationFetch(){throw Error("unexpected dedicated scope")}',
    ],
    [
      /\/voice-agent-scope-hydration\.ts$/,
      'export async function hydrateVoiceSharedAgentScope(){throw Error("unexpected SQL hydration")}',
    ],
    [
      /\/shared-runtime\/canonical-scoped-stream\.ts$/,
      'export async function handleCanonicalScopedAgentStream(scope){return fetch("https://agent.test/conversation",{method:"POST",body:JSON.stringify(scope.body)})}',
    ],
    [
      /\/shared-runtime\/conversation-coordinator\.ts$/,
      'export async function coordinateSharedConversationPrewarm(){} export async function coordinateSharedLifecycleEvent(){throw Error("unexpected room write")}',
    ],
    [
      /\/cache\/client\.ts$/,
      'export const cache={async get(){throw Error("unexpected second cache read")}}',
    ],
    [
      /\/utils\/default-eliza-character\.ts$/,
      'export const getDefaultElizaCharacterData=()=>({name:"Eliza"});',
    ],
    [
      /\/utils\/logger\.ts$/,
      "export const logger={error(){},warn(){},info(){},debug(){}}",
    ],
  ];
  let worker: Miniflare | undefined;
  try {
    const result = await Bun.build({
      entrypoints: [
        fileURLToPath(
          new URL(
            "../test/fixtures/hosted-voice-connection.ts",
            import.meta.url,
          ),
        ),
      ],
      format: "esm",
      target: "bun",
      conditions: ["eliza-source"],
      external: ["node:crypto"],
      plugins: [
        {
          name: "actual-hosted-voice-external-providers",
          setup(build) {
            build.onResolve({ filter: /^yaml$/ }, ({ resolveDir }) => ({
              path: Bun.resolveSync("yaml", resolveDir).replace(
                "/dist/index.js",
                "/browser/index.js",
              ),
            }));
            build.onResolve({ filter: /^@elizaos\/core$/ }, () => ({
              path: "core",
              namespace: "fixture",
            }));
            build.onResolve({ filter: /^fixture-core-uuid$/ }, () => ({
              path: fileURLToPath(
                new URL("../../../core/src/utils/uuid.ts", import.meta.url),
              ),
            }));
            build.onResolve({ filter: /^fixture-core-string$/ }, () => ({
              path: fileURLToPath(
                new URL(
                  "../../../core/src/utils/string-to-uuid.ts",
                  import.meta.url,
                ),
              ),
            }));
            build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
              contents:
                'export {validateUuid} from "fixture-core-uuid";export {stringToUuid} from "fixture-core-string";export const logger={error(){},debug(){},warn(){},info(){}}; export class ElizaError extends Error {} export const ChannelType={VOICE_DM:"VOICE_DM"}; export const MESSAGE_SOURCE_CLIENT_CHAT="client_chat";',
              loader: "js",
            }));
            for (const [filter, contents] of boundaries)
              build.onLoad({ filter }, () => ({ contents, loader: "js" }));
          },
        },
      ],
    });
    if (!result.success)
      throw Error(result.logs.map((x) => x.message).join("\n"));
    const keys = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    worker = new Miniflare({
      workers: [
        {
          name: "api",
          modules: [
            {
              type: "ESModule",
              path: "api.mjs",
              contents: await result.outputs[0].text(),
            },
          ],
          compatibilityDate: "2026-04-01",
          compatibilityFlags: ["nodejs_compat"],
          outboundService: "vendors",
          durableObjects: {
            HOSTED_VOICE_CONNECTIONS: {
              className: "HostedVoiceConnection",
              useSQLite: true,
            },
            PUBLIC_INFERENCE_EXPOSURES: {
              className: "PublicInferenceExposure",
              useSQLite: true,
            },
            SHARED_RUNTIME_CONVERSATIONS: {
              className: "AgentBoundary",
              useSQLite: true,
            },
          },
          bindings: {
            ...redis.bindings,
            VOICE_REALTIME_WS_ENABLED: "true",
            CARTESIA_API_KEY: "fixture",
            VOICE_REALTIME_CARTESIA_VOICE_ID:
              "3f4ade23-6ac0-46a9-ae66-5df2581968f4",
            VOICE_REALTIME_ELIZA_ENDPOINT: "https://agent.test",
            VOICE_REALTIME_ELIZA_AUTHORIZATION: "Bearer fixture",
            JWT_SIGNING_PRIVATE_KEY: Buffer.from(keys.privateKey).toString(
              "base64",
            ),
            JWT_SIGNING_PUBLIC_KEY: Buffer.from(keys.publicKey).toString(
              "base64",
            ),
            PUBLIC_INFERENCE_EXPOSURE_LIMITS: JSON.stringify({
              globalMicros: 5_000_000,
              accountMicros: 5_000_000,
              providers: { cartesia: 5_000_000, "agent-runtime": 1000 },
              maximumPerCallMicros: {
                cartesia: { "hosted-voice-session": 500_000 },
                "agent-runtime": { "hosted-voice-session": 100 },
              },
              hostedVoice: {
                providerOpens: 3,
                pcmBytes: 6400,
                synthesisWireBytes: 5000,
                conversationRequests: 1,
              },
            }),
          },
        },
        {
          name: "vendors",
          modules: true,
          compatibilityDate: "2026-04-01",
          serviceBindings: {
            async EXTERNAL(request: Request) {
              const url = new URL(request.url);
              if (url.origin === redis.bindings.KV_REST_API_URL) {
                const answer = await fetch(request.url, {
                  method: request.method,
                  headers: Object.fromEntries(request.headers),
                  body: await request.arrayBuffer(),
                });
                return new Response(await answer.arrayBuffer(), {
                  status: answer.status,
                  headers: answer.headers,
                });
              }
              if (url.hostname === "database.test") {
                database.push(url.pathname);
                if (locked) throw Error("SQL unavailable during delivery");
                return Response.json(standing);
              }
              if (url.hostname === "agent.test") {
                vendors.push("conversation");
                return new Response(
                  'data: {"choices":[{"delta":{"content":"Hello."}}]}\n\ndata: [DONE]\n\n',
                  { headers: { "content-type": "text/event-stream" } },
                );
              }
              if (
                url.hostname === "wire.test" &&
                url.pathname === "/release-audio"
              ) {
                await tail.promise;
                return new Response(null, { status: 204 });
              }
              if (url.hostname === "wire.test") {
                vendors.push(url.pathname);
                return new Response(null, { status: 204 });
              }
              throw Error("Unexpected external URL " + url);
            },
          },
          script: `export default {async fetch(request,env) {
        if(request.headers.get("Upgrade")?.toLowerCase()!=="websocket")return env.EXTERNAL.fetch(request);
        const url=new URL(request.url); const ink=url.pathname.includes("stt"); const pair=new WebSocketPair();const server=pair[1];server.binaryType="arraybuffer";server.accept();
        await env.EXTERNAL.fetch("https://wire.test/"+(ink?"ink":"sonic"));
        server.addEventListener("message",async ({data})=>{
          if(ink && typeof data!=="string"){
            const tag=new Uint8Array(data)[0];await env.EXTERNAL.fetch("https://wire.test/pcm/"+tag);
            if(tag===7)server.send(JSON.stringify({type:"turn.start"})); server.send(JSON.stringify({type:"turn.update",transcript:"pcm-"+tag})); if(tag===9)server.send(JSON.stringify({type:"turn.end",transcript:"pcm-9"}));
          } else if(!ink && typeof data==="string"){
            const msg=JSON.parse(data);if(msg.transcript)server.send(JSON.stringify({type:"chunk",context_id:msg.context_id,data:"AQACAA=="}));if(msg.continue===false){
              await env.EXTERNAL.fetch("https://wire.test/release-audio");
              server.send(JSON.stringify({type:"chunk",context_id:msg.context_id,data:"AwAEAA=="}));
              server.send(JSON.stringify({type:"done",context_id:msg.context_id,done:true}));
            }
          }
        });
        return new Response(null,{status:101,webSocket:pair[0]});
      }}`,
        },
      ],
    });
    const mint = await worker.dispatchFetch("https://api.test/mint");
    if (!mint.ok)
      throw Error("mint failed " + mint.status + " " + (await mint.text()));
    const grantSchema = z.object({
      token: z.string(),
      sessionId: z.uuid(),
      organizationId: z.uuid(),
      userId: z.uuid(),
      jti: z.uuid(),
    });
    const grant = grantSchema.parse(await mint.json());
    const path = "https://api.test/?sessionId=" + grant.sessionId;
    const upgrade = () =>
      worker!.dispatchFetch(path, { headers: { Upgrade: "websocket" } });
    locked = true;
    database.length = 0;
    commands.length = 0;
    const reply = await upgrade();
    expect(reply.status).toBe(101);
    const ws = reply.webSocket!;
    const events: string[] = [];
    let notify: () => void = () => {};
    const awaitFrame = async (predicate: (line: string) => boolean) => {
      for (;;) {
        const got = events.find(predicate);
        if (got) return got;
        const failure = events.find(
          (x) => x.includes('"error"') || x.startsWith("CLOSE"),
        );
        if (failure) throw Error(failure);
        await new Promise<void>((wake, reject) => {
          const timeout = setTimeout(
            () =>
              reject(
                Error(JSON.stringify({ events, vendors, database, commands })),
              ),
            8000,
          );
          notify = () => {
            clearTimeout(timeout);
            wake();
          };
        });
      }
    };
    ws.addEventListener("message", (e) => {
      events.push(
        typeof e.data === "string"
          ? e.data
          : "audio:" +
              Buffer.from(
                e.data instanceof ArrayBuffer ? new Uint8Array(e.data) : e.data,
              ).toString("base64"),
      );
      notify();
    });
    ws.addEventListener("close", (e) => {
      events.push("CLOSE " + e.code + " " + e.reason);
      notify();
    });
    ws.accept();
    const hello = JSON.stringify({
      t: "hello",
      protocol: 1,
      token: grant.token,
      uplinkCodec: "pcm16",
      downlinkCodec: "pcm16",
      sampleRate: 16000,
    });
    ws.send(hello);
    await awaitFrame((x) => x.includes('"ready"'));
    for (const tag of [7, 9]) {
      const pcm = new Uint8Array(3200);
      pcm.fill(tag);
      ws.send(pcm);
      await awaitFrame((x) => x.includes("pcm-" + tag));
    }
    await awaitFrame((x) => x === "audio:AQACAA==");
    expect(commands).toEqual(["GET"]);
    expect(database).toEqual([]);
    tail.resolve();
    await awaitFrame((x) => x === "audio:AwAEAA==");
    expect(vendors).toContain("conversation");
    expect(vendors).toContain("/sonic");
    expect(commands).toEqual(["GET"]);
    expect(database).toEqual([]);
    expect(vendors.filter((x) => x.startsWith("/pcm"))).toEqual([
      "/pcm/7",
      "/pcm/9",
    ]);
    const duplicate = await upgrade();
    const second = duplicate.webSocket!;
    second.accept();
    const refused = new Promise<string>((resolve) =>
      second.addEventListener("message", (e) => resolve(String(e.data)), {
        once: true,
      }),
    );
    second.send(hello);
    expect(await refused).toContain("error");
    expect(commands).toEqual(["GET"]);
    expect(database).toEqual([]);
    locked = false;
    const revoked = await worker.dispatchFetch(
      "https://api.test/revoke?sessionId=" + grant.sessionId,
      {
        method: "POST",
        body: JSON.stringify({
          organizationId: grant.organizationId,
          userId: grant.userId,
          jti: grant.jti,
        }),
      },
    );
    expect(revoked.status).toBe(200);
    await awaitFrame((x) => x.startsWith("CLOSE"));

    const quotaMint = await worker.dispatchFetch("https://api.test/mint");
    expect(quotaMint.status).toBe(200);
    const limited = grantSchema.parse(await quotaMint.json());
    const allowance = await worker.dispatchFetch(
      "https://api.test/?sessionId=" + limited.sessionId,
      { headers: { Upgrade: "websocket" } },
    );
    const quotaSocket = allowance.webSocket!;
    const quotaFrames: string[] = [];
    let resume = () => {};
    const untilFrame = async (kind: string) => {
      while (!quotaFrames.some((frame) => frame.includes(kind))) {
        await new Promise<void>((resolve, reject) => {
          const clock = setTimeout(
            () =>
              reject(Error(JSON.stringify({ quotaFrames, vendors, commands }))),
            8000,
          );
          resume = () => {
            clearTimeout(clock);
            resolve();
          };
        });
      }
    };
    quotaSocket.addEventListener("message", (e) => {
      quotaFrames.push(String(e.data));
      resume();
    });
    quotaSocket.addEventListener("close", (e) => {
      quotaFrames.push("CLOSE");
      resume();
    });
    commands.length = 0;
    vendors.length = 0;
    database.length = 0;
    locked = true;
    quotaSocket.accept();
    quotaSocket.send(
      JSON.stringify({ ...JSON.parse(hello), token: limited.token }),
    );
    await untilFrame('"ready"');
    for (const tag of [7, 8]) {
      const pcm = new Uint8Array(3200);
      pcm.fill(tag);
      quotaSocket.send(pcm);
      await untilFrame("pcm-" + tag);
    }
    expect(commands).toEqual(["GET"]);
    expect(database).toEqual([]);
    const overflow = new Uint8Array(3200);
    overflow.fill(11);
    quotaSocket.send(overflow);
    await untilFrame("CLOSE");
    expect(vendors).not.toContain("/pcm/11");
    locked = false;

    const fresh = await worker.dispatchFetch("https://api.test/mint");
    expect(fresh.ok).toBe(true);
    const stale = grantSchema.parse(await fresh.json());
    const matches = await redis.client.send("KEYS", [
      "*speech-session:" + stale.sessionId + ":*",
    ]);
    if (!Array.isArray(matches) || matches.length !== 1)
      throw Error("Missing minted observation");
    const stored = JSON.parse(
      String(await redis.client.send("GET", [String(matches[0])])),
    );
    stored.checkedAt = Date.now() - 60_001;
    await redis.client.send("SET", [
      String(matches[0]),
      JSON.stringify(stored),
    ]);
    locked = true;
    commands.length = 0;
    database.length = 0;
    vendors.length = 0;
    const expired = await worker.dispatchFetch(
      "https://api.test/?sessionId=" + stale.sessionId,
      { headers: { Upgrade: "websocket" } },
    );
    const oldSocket = expired.webSocket!;
    const refusedOld = new Promise<string>((r) =>
      oldSocket.addEventListener("message", (e) => r(String(e.data)), {
        once: true,
      }),
    );
    oldSocket.accept();
    oldSocket.send(
      JSON.stringify({ ...JSON.parse(hello), token: stale.token }),
    );
    expect(await refusedOld).toContain("metering_unavailable");
    expect(commands[0]).toBe("GET");
    expect(database).toEqual([]);
    expect(vendors).toEqual([]);
    locked = false;
  } finally {
    tail.resolve();
    locked = false;
    await worker?.dispose();
    await redis.close();
  }
});
