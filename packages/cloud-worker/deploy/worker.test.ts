// spec/cloud/deployment.md, "Story: Serve the deployment from a Worker"
import { once } from "node:events"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { createConnection, createServer, type Socket } from "node:net"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Test from "@alchemy.run/test/Vitest"
import * as Alchemy from "alchemy"
import { SecureRandom } from "effect/crypto"
import * as Effect from "effect/Effect"
import * as ManagedRuntime from "effect/ManagedRuntime"
import { Client } from "pg"
import { afterAll as vitestAfterAll, beforeAll as vitestBeforeAll, expect, test as vitestTest } from "vitest"
import { hashAssetDirectory, resolveStage, verifyDeploymentEndpoints } from "vibestack/alchemy"
import { addCredits } from "../dist/src/billing/funds.js"
import { inferenceCredential } from "../dist/src/http/request-auth.js"
import { signInWithProof } from "../dist/src/identity-store.js"
import type { ObservedInferenceGrant } from "../dist/src/services/inference-admission.js"
import { publicInferenceCapacity, reconcilePublicPermit, requirePublicInferenceCapacity } from "../dist/src/services/public-inference-capacity.js"
import { Store, storeLayer } from "../dist/src/store/store.js"
import { cachedCloudWorker } from "../dist/src/worker.js"
import { warmCredential } from "../dist/src/worker/canonical.js"
import { serveInferenceCache } from "../test/support/database.ts"
import { llmFake } from "../test/support/llm-fake.ts"
import { oneSecondWav, recordingForm } from "../test/support/recording.ts"
import { speechFake, spokenTranscript, synthesizedAudio } from "../test/support/fake-speech.ts"
import { startFakeServer } from "../test/support/fakes.ts"
import { openBackupDatabase } from "../test/support/password-backup.ts"
import { testDatabaseIdentity } from "../test/support/profile.ts"
import { openRelay } from "../test/support/relay-socket.ts"
import { workerBindings, type WorkerDeployment } from "../test/support/worker.ts"

const packageDir = path.resolve(import.meta.dirname, "..")
const pagesDir = path.join(packageDir, "dist/pages")
const entryMain = path.join(packageDir, "dist/worker/entry.mjs")
const stage = resolveStage({ mode: "test", cwd: packageDir }).stage

const opus = new Uint8Array(Buffer.from("T2dnUwACAAAAAAAAAAB9/1QyAAAAADDJH1MBE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAH3/VDIBAAAAan2CxAE8T3B1c1RhZ3MMAAAATGF2ZjYzLjEuMTAxAQAAABwAAABlbmNvZGVyPUxhdmM2My4xLjEwMSBsaWJvcHVzT2dnUwAEuBcAAAAAAAB9/1QyAgAAAOPa5XQHAwMDAwMDA/j//vj//vj//vj//vj//vj//vj//g==", "base64"))
const resources = new AsyncDisposableStack()
const profile = { api: "https://api.staging.example.com", web: "https://www.staging.example.com", digest: testDatabaseIdentity }
const transcriptionOnly = { synthesis: false, realtime: false, transcription: ["pcm", "opus"] }
let partial: Awaited<ReturnType<typeof prepareCachedSpeech>>
let speech: Awaited<ReturnType<typeof prepareCachedSpeech>>

async function prepareCachedSpeech(database: Awaited<ReturnType<typeof openBackupDatabase>>, speechOperations?: WorkerDeployment["speechOperations"]) {
  type Cutoff = { readonly at: number; readonly sessionId: string | undefined; readonly restore: () => Promise<void>; mark: { readonly committedAt: number; readonly returnedAt: number } | null }
  let cutoff: Cutoff | undefined
  let pauseDispatch: { readonly seen: (key: string) => void; readonly release: Promise<void> } | undefined
  let connected = true
  const peers = new Set<Socket>()
  let observeDatabase: ((client: Socket, server: Socket) => void) | undefined
  let drained: (() => void) | undefined
  const notifyDrained = () => {
    if (peers.size === 0) {
      const done = drained
      drained = undefined
      done?.()
    }
  }
  const upstream = new URL(database.databaseUrl)
  const upstreamPort = Number(upstream.port)
  const proxy = createServer((client) => {
    if (!connected) { client.destroy(); return }
    const server = createConnection({ host: upstream.hostname, port: upstreamPort })
    observeDatabase?.(client, server)
    peers.add(client)
    client.on("close", () => { peers.delete(client); server.destroy(); notifyDrained() })
    server.on("close", () => client.destroy())
    client.on("error", () => server.destroy())
    server.on("error", () => client.destroy())
    client.pipe(server).pipe(client)
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  resources.defer(async () => {
    for (const socket of peers) socket.destroy()
    await new Promise<void>((done) => proxy.close(() => done()))
  })
  const address = proxy.address()
  if (!address || typeof address === "string") throw new Error("Missing fixture SQL address")
  upstream.port = String(address.port)
  const cache = await serveInferenceCache(undefined, async (args, result) => {
    const key = args[3]
    if (args[0] !== "EVAL" || result !== "fresh" || typeof key !== "string") return
    const paused = pauseDispatch
    if (paused && key.includes(":usage:call:")) {
      paused.seen(key)
      await paused.release
    }
    const armed = cutoff
    if (!armed?.sessionId || !key.endsWith("speech:socket:" + armed.sessionId)) return
    const committedAt = Date.now()
    await Effect.runPromise(Effect.sleep(Math.max(0, armed.at + 16 - Date.now())))
    armed.mark = { committedAt, returnedAt: Date.now() }
  })
  resources.defer(cache.close)
  const network = await startFakeServer()
  resources.defer(network.close)
  const voice = speechFake()
  const receiptsAtProviderStart: number[] = []
  async function redis(...args: string[]): Promise<unknown> {
    const answer = await fetch(cache.url, { method: "POST", headers: { authorization: `Bearer ${cache.token}` },
      body: JSON.stringify(args), signal: AbortSignal.timeout(2500) })
    if (!answer.ok) throw new Error("Redis inspection failed")
    const result: { readonly result: unknown } = await answer.json()
    return result.result
  }
  const llm = llmFake()
  network.mount("/llm/", llm.handler)
  voice.install({ ...network, upgrade(prefix, handler) {
    network.upgrade(prefix, (request, socket, head) => {
      void (async () => {
        const keys = await redis("KEYS", "*usage:call:*")
        if (!Array.isArray(keys)) throw new Error("Redis returned invalid receipt keys")
        receiptsAtProviderStart.push(keys.length)
        handler(request, socket, head)
      })().catch(() => socket.destroy())
    })
  } })
  const email = speechOperations ? "workerd-transcription@example.test" : "workerd-speech@example.test"
  const { account, access } = await Effect.runPromise(Effect.provide(signInWithProof(database.db, {
    provider: "email", subject: email, email,
  }), SecureRandom.layerWebCrypto))
  const organizationId: unknown = (await database.db.query("SELECT organization_id FROM accounts WHERE key=$1", [account.id])).rows[0]?.organization_id
  if (typeof organizationId !== "string") throw new Error("Fixture account has no organization")
  await Effect.runPromise(Effect.provide(addCredits({ organizationId, amount: 2_000_000, requestKey: email }),
    storeLayer({ kind: "pg", url: database.databaseUrl })))
  const bindings = { ...workerBindings({ ...profile, fakeUrl: network.url, speechOperations }), DATABASE_URL: database.databaseUrl,
    INFERENCE_CACHE_URL: cache.url, INFERENCE_CACHE_TOKEN: cache.token }
  const headers = { authorization: `Bearer ${access}`, "content-type": "application/json", "cf-connecting-ip": "127.0.0.7" }
  const delayed = new Set<Promise<unknown>>()
  const warm = cachedCloudWorker()
  const warming = await warm.fetch(new Request(`${profile.api}/api/v1/models`, { headers }), bindings, {
    waitUntil(work) { delayed.add(work) },
  })
  expect(warming.status).toBe(503)
  await warming.text()
  await Promise.all(delayed)
  const credential = inferenceCredential(headers.authorization)
  if (credential?.kind !== "session") throw new Error("Expected the warmed session credential")
  const grantPattern = `*:grants:*:credential:session:${credential.digest}`
  async function observeNextCutoff(sessionId?: string): Promise<Cutoff> {
    const holdDispatch = sessionId !== undefined
    const keys = await redis("KEYS", grantPattern)
    if (!Array.isArray(keys) || keys.length !== 1 || typeof keys[0] !== "string") throw new Error("Expected one warmed session grant")
    const key = keys[0]
    const raw = await redis("GET", key)
    if (typeof raw !== "string") throw new Error("Expected an encoded session grant")
    const entry: unknown = JSON.parse(raw)
    if (!entry || typeof entry !== "object" || !("decision" in entry) || !entry.decision || typeof entry.decision !== "object" ||
        !("grant" in entry.decision) || !entry.decision.grant || typeof entry.decision.grant !== "object") throw new Error("Expected an allowed session grant")
    const at = Date.now() + (holdDispatch ? 1700 : 3000)
    await redis("SET", key, JSON.stringify({ ...entry, decision: { ...entry.decision, grant: { ...entry.decision.grant, expiresAt: at } } }))
    const observed: Cutoff = { at, sessionId, mark: null, restore: async () => { await redis("SET", key, raw) } }
    cutoff = holdDispatch ? observed : undefined
    return observed
  }
  async function withDispatchedReceipt(journey: () => Promise<void>) {
    const seen = Promise.withResolvers<string>()
    const release = Promise.withResolvers<void>()
    const calls = () => llm.bodies.length + voice.synthesized.length + voice.transcribed.length
    const before = calls()
    pauseDispatch = { seen: seen.resolve, release: release.promise }
    const request = journey()
    try {
      const key = await Promise.race([seen.promise, request.then(() => undefined)])
      expect(key).toBeDefined()
      if (key === undefined) throw new Error("The provider path returned before opening its Redis receipt")
      const stored = await redis("HMGET", key, "state", "receipt")
      expect(stored).toEqual(["dispatched", expect.stringContaining('"publicPermitId"')])
      expect(calls()).toBe(before)
    } finally {
      pauseDispatch = undefined
      release.resolve()
    }
    await request
  }
  async function signOut(): Promise<number> {
    const response = await warm.fetch(new Request(`${profile.api}/api/v1/auth/logout`, { method: "POST", headers }), bindings)
    await response.text()
    const pending = new Set<Promise<unknown>>()
    warmCredential(bindings, access, { waitUntil(work) { pending.add(work) } })
    while (pending.size > 0) {
      const batch = [...pending]
      pending.clear()
      await Promise.all(batch)
    }
    return response.status
  }
  const spendLimits = { globalMicros: 50_000, accountMicros: 50_000, providers: { llm: 50_000, cartesia: 50_000 },
    batchMicrosPerSecond: 400, maximumPerCallMicros: { llm: { "chat/upstream-chat": 200 }, cartesia: { "synthesis/model-1/voice-1": 300, "transcription/pcm": 400, "transcription/opus": 400, "realtime-window": 500 } } }
  return { bindings: { ...bindings, DATABASE_URL: upstream.href, PUBLIC_INFERENCE_EXPOSURE_LIMITS: JSON.stringify(spendLimits) },
    async standing() {
      const work = new Set<Promise<unknown>>()
      warmCredential(bindings, access, { waitUntil(promise) { work.add(promise) } })
      while (work.size > 0) { const batch = [...work]; work.clear(); await Promise.all(batch) }
    },
    async reservations() {
      const result = await database.db.query("SELECT maximum::integer AS maximum, COUNT(*)::integer AS issued FROM public_inference_permits WHERE $1=ANY(scopes) GROUP BY maximum ORDER BY maximum", ["org/" + organizationId])
      return Object.fromEntries(result.rows.map((row) => [row.maximum, row.issued]))
    },
    observeRefill() {
      type Connection = {
        readonly client: Socket
        readonly server: Socket
        upstreamConnected: boolean
      }
      const connections: Connection[] = []
      let accepted = 0
      const phases = (socket: Socket) => ({
        sent: socket.bytesRead > 0, ended: socket.readableEnded, closed: socket.closed, error: socket.errored !== null,
      })
      observeDatabase = (client, server) => {
        accepted += 1
        if (connections.length >= 4) return
        const connection: Connection = { client, server, upstreamConnected: false }
        connections.push(connection)
        server.once("connect", () => { connection.upstreamConnected = true })
      }
      return {
        snapshot: () => ({
          accepted,
          connections: connections.map(({ client, server, upstreamConnected }) => ({
            upstreamConnected, worker: phases(client), upstream: phases(server),
          })),
        }),
        stop: () => { observeDatabase = undefined },
      }
    },
    async disconnectDatabase() {
      connected = false
      if (peers.size > 0) {
        await Promise.race([
          new Promise<void>((done) => { drained = done }),
          Effect.runPromise(Effect.sleep(5_000)),
        ])
        drained = undefined
      }
      for (const socket of peers) socket.destroy()
    },

    headers, receiptsAtProviderStart, voice, observeNextCutoff, withDispatchedReceipt, signOut,
    async receiptKeys(sessionId: string) {
      const keys = await redis("KEYS", "*usage:call:*" + sessionId + "*")
      if (!Array.isArray(keys) || keys.some((key) => typeof key !== "string")) throw new Error("Redis returned invalid receipt keys")
      return keys
    },
    receiptState: (key: string) => redis("HMGET", key, "state", "settlement"),
  }
}

vitestBeforeAll(async () => {
  const openWorkerDatabase = async () => {
    const database = await openBackupDatabase()
    resources.defer(database.close)
    await database.db.query("INSERT INTO cloud_identity (digest, environment, created_at) VALUES ($1, $2, $3)", [testDatabaseIdentity, "staging", 1])
    await database.db.query("INSERT INTO model_prices (model_id,input_per_1k,cached_input_per_1k,output_per_1k,updated_at) VALUES ('test-chat',1,1,2,1)")
    return database
  }
  speech = await prepareCachedSpeech(await openWorkerDatabase())
  partial = await prepareCachedSpeech(await openWorkerDatabase(), transcriptionOnly)
}, 60_000)

vitestAfterAll(async () => { await resources.disposeAsync() })

const CloudWorkerWorkerdStack = Alchemy.Stack(
  "ElizaCloudWorkerWorkerdTest",
  {
    providers: Cloudflare.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const assets = hashAssetDirectory(pagesDir)
    const worker = yield* Cloudflare.Worker("ElizaCloudApi", {
      main: entryMain,
      bundle: false,
      compatibility: {
        date: "2026-10-15",
        flags: ["nodejs_compat"],
      },
      assets: {
        directory: assets.directory,
        hash: assets.hash,
        runWorkerFirst: true,
      },
      workersDev: true,
      env: partial.bindings,
    })
    const cached = yield* Cloudflare.Worker("ElizaCachedCloudApi", {
      main: entryMain,
      bundle: false,
      compatibility: { date: "2026-10-15", flags: ["nodejs_compat"] },
      workersDev: true,
      env: speech.bindings,
    })
    return { url: worker.url, assetHash: assets.hash, cachedUrl: cached.url }
  }),
)

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
  stage,
})

const stack = beforeAll(deploy(CloudWorkerWorkerdStack))
afterAll(destroy(CloudWorkerWorkerdStack))

test(
  'serves health, public service document, sign-in methods, and constrained recording formats inside local workerd (spec/cloud/deployment.md, "Story: Serve the deployment from a Worker"; spec/cloud/deployment.md, "A deployment serves the speech operations it advertises")',
  Effect.gen(function* () {
    const outputs = yield* stack
    expect(outputs?.url).toMatch(/^http:\/\/(?:localhost|127\.0\.0\.1):/)
    const url = outputs?.url
    if (!url) throw new Error("Missing local workerd URL")
    const receipt = yield* Effect.promise(() =>
      verifyDeploymentEndpoints(
        url,
        [
          {
            path: "/api/health",
            expectedStatus: 200,
            expectJson: (parsed) =>
              typeof parsed === "object" && parsed !== null && (parsed as { status?: unknown }).status === "ok"
                ? true
                : "health response missing status=ok",
          },
          {
            path: "/api/public/service",
            expectedStatus: 200,
            expectJson: (parsed) => {
              const body = parsed as { success?: unknown; version?: unknown } | null
              return typeof body === "object" && body !== null && body.success === true && body.version === 1
                ? true
                : "public service response invalid"
            },
          },
          {
            path: "/api/v1/auth/methods",
            expectedStatus: 200,
            expectJson: (parsed) => {
              const body = parsed as { email?: unknown; sms?: unknown; google?: unknown } | null
              return typeof body === "object"
                && body !== null
                && body.email === true
                && body.sms === false
                && body.google === true
                ? true
                : `unexpected auth methods: ${JSON.stringify(parsed)}`
            },
          },
          {
            path: "/api/v1/subscriptions/checkout/payer?outcome=paid",
            expectedStatus: 404,
            expectJson: (parsed) => {
              const body = parsed as { error?: unknown; retryable?: unknown } | null
              return body?.error === "capability_unavailable" && body.retryable === false
                ? true
                : `expected capability_unavailable refusal: ${JSON.stringify(parsed)}`
            },
          },
          {
            path: "/return-to-app.html",
            expectedStatus: 404,
          },
        ],
        { assetHash: outputs.assetHash, maxAttempts: 6, initialDelayMs: 250, maxDelayMs: 2000 },
      ),
    )
    expect(receipt.ok).toBe(true)
    expect(receipt.probes).toHaveLength(5)
    yield* Effect.promise(async () => {
      const service = await (await fetch(url + "/api/public/service")).json()
      expect(service.service.speech).toEqual({ ...transcriptionOnly, maximumUploadBytes: 25 * 1024 * 1024 })
      await partial.standing()
      for (const route of ["tts", "speech/consent", "speech/session"]) {
        const response = await fetch(url + "/api/v1/voice/" + route, { method: "POST", headers: partial.headers, body: JSON.stringify({ text: "Unavailable", consent: true }) })
        expect([response.status, (await response.json()).error]).toEqual([404, "capability_unavailable"])
      }
      const transcribe = (body: FormData) => fetch(url + "/api/v1/voice/stt", { method: "POST", headers: { authorization: partial.headers.authorization }, body })
      const invalid = await transcribe(recordingForm({}, "audio/ogg", opus.slice(0, -1)))
      expect([invalid.status, (await invalid.json()).error]).toEqual([400, "invalid_request"])
      const recordings = [() => recordingForm({}), () => recordingForm({}, "audio/ogg", opus)]
      for (const [index, recording] of recordings.entries()) {
        const warm = await transcribe(recording())
        expect(warm.status).toBe(503)
        await warm.text()
        await expect.poll(partial.reservations, { timeout: 10_000 }).toHaveProperty("400", 4 * (index + 1))
      }
      await partial.disconnectDatabase()
      for (const recording of recordings) await partial.withDispatchedReceipt(async () => {
        const heard = await transcribe(recording())
        expect(heard.status).toBe(200)
        expect(await heard.text()).toContain(spokenTranscript)
      })
      expect(partial.voice.connections).toHaveLength(0)
    })
  }),
)


test('records chat and speech before provider dispatch, and starts live speech within its authorization deadline (spec/cloud/services/speechSession.md, "Story: Start speech only from a consent I gave"; spec/cloud/services/speechRelay.md, "Every end of a socket is one error and a close code for its cause, except a stop the device asked for, and only funding carries a reason"; spec/cloud/services/speechRelay.md, "Story: Speak the relay protocol on one socket"; spec/cloud/identity/requestAuth.md, "Inference reads one cached decision and refreshes it outside the request"; spec/cloud/shared/metering.md, "A call reaches its provider only after its hold is durably marked dispatched")',
  Effect.gen(function* () {
    const url = (yield* stack)?.cachedUrl
    if (!url) throw new Error("Missing cached workerd URL")
    yield* Effect.promise(async () => {
      const signal = AbortSignal.timeout(45_000)
      await speech.standing()
      const models = await fetch(`${url}/api/v1/models`, { headers: speech.headers, signal })
      expect(models.status).toBe(200)
      await models.text()
      const send = (route: string, body: object) => fetch(`${url}/api/v1/voice/speech/${route}`, {
        method: "POST", headers: speech.headers, body: JSON.stringify(body), signal,
      })
      const installedConsent = async () => {
        const consent = await send("consent", {})
        expect(consent.status).toBe(200)
        const { consentNonce }: { readonly consentNonce?: unknown } = await consent.json()
        if (typeof consentNonce !== "string") throw new Error("Missing speech consent nonce")
        return { consentNonce }
      }
      const open = async (consent: { readonly consent: true } | { readonly consentNonce: string }) => {
        const minted = await send("session", consent)
        expect(minted.status).toBe(200)
        const { sessionId, token }: { readonly sessionId?: unknown; readonly token?: unknown } = await minted.json()
        if (typeof sessionId !== "string" || typeof token !== "string") throw new Error("Missing speech session ticket")
        return { sessionId, token, relay: await openRelay(url, sessionId) }
      }
      const transcribe = (body: FormData) => fetch(url + "/api/v1/voice/stt", { method: "POST", headers: { authorization: speech.headers.authorization }, body, signal })
      const requests = [
        () => fetch(url + "/api/v1/chat/completions", { method: "POST", headers: speech.headers, body: JSON.stringify({ model: "test-chat", messages: [{ role: "user", content: "Hello" }] }), signal }),
        () => fetch(url + "/api/v1/voice/tts", { method: "POST", headers: speech.headers, body: JSON.stringify({ text: "Read this aloud" }), signal }),
        () => transcribe(recordingForm({})),
        () => transcribe(recordingForm({}, "audio/ogg", opus)),
      ]
      const disguised = oneSecondWav()
      new DataView(disguised.buffer).setUint32(28, 3_200_000, true)
      const unsupported = await fetch(url + "/api/v1/voice/stt", { method: "POST", headers: { authorization: speech.headers.authorization }, body: recordingForm({}, "audio/wav", disguised), signal })
      expect(unsupported.status).toBe(503)
      await unsupported.text()
      const incomplete = await transcribe(recordingForm({}, "audio/ogg", opus.slice(0, -1)))
      expect(incomplete.status).toBe(503)
      await incomplete.text()
      expect(await speech.reservations()).toEqual({})
      for (const [index, issue] of requests.entries()) {
        const denied = await issue()
        expect(denied.status).toBe(503)
        await denied.text()
        await expect.poll(speech.reservations, { timeout: 10_000 }).toHaveProperty(String([200, 300, 400, 400][index]), index === 3 ? 8 : 4)
      }
      const cold = await open({ consent: true })
      const refill = speech.observeRefill()
      try {
        try {
          cold.relay.send({ t: "hello", token: cold.token, errorReasons: true, extend: true })
          await cold.relay.until((frame) => frame.kind === "close")
          expect(speech.voice.connections).toHaveLength(0)
        } finally { cold.relay.close() }
        await expect.poll(speech.reservations, { timeout: 10_000 }).toEqual({ 200: 4, 300: 4, 400: 8, 500: 4 })
      } catch (cause) {
        throw new Error(`Cold speech refill database phases: ${JSON.stringify(refill.snapshot())}`, { cause })
      } finally { refill.stop() }
      await speech.disconnectDatabase()
      const { relay, token } = await open({ consent: true })
      const liveCutoff = await speech.observeNextCutoff()
      try {
        relay.send({ t: "hello", token, errorReasons: true, extend: true })
        const received = await Promise.race([relay.until((frame) => frame.kind === "text" && frame.frame.t === "ready"),
          once(signal, "abort").then(() => { throw new Error("Timed out waiting for speech relay") })])
        const ready = received.some((frame) => frame.kind === "text" && frame.frame.t === "ready")
        expect({ ready, receiptsAtProviderStart: speech.receiptsAtProviderStart, providers: speech.voice.connections.length })
          .toEqual({ ready: true, receiptsAtProviderStart: [2, 2], providers: 2 })
        relay.send({ t: "prepare", id: "before-cutoff" })
        relay.send({ t: "tts", id: "before-cutoff", text: "Allowed before the cutoff", flush: true })
        await expect.poll(() => speech.voice.ttsMessages.length, { timeout: 1000 }).toBeGreaterThan(0)
        expect(Date.now()).toBeLessThan(liveCutoff.at)
        const before = speech.voice.ttsMessages.length
        await Effect.runPromise(Effect.sleep(Math.max(0, liveCutoff.at + 16 - Date.now())))
        relay.send({ t: "prepare", id: "after-cutoff" })
        relay.send({ t: "tts", id: "after-cutoff", text: "Blocked after the cutoff", flush: true })
        await Promise.race([relay.until((frame) => frame.kind === "close"),
          once(signal, "abort").then(() => { throw new Error("Timed out waiting for the expired open speech relay") })])
        expect(speech.voice.ttsMessages).toHaveLength(before)
      } finally {
        relay.close()
        await liveCutoff.restore()
      }
      const installed = await installedConsent()
      const expired = await open(installed)
      let cutoff: Awaited<ReturnType<typeof speech.observeNextCutoff>> | undefined
      try {
        const replay = await send("session", installed)
        const missing = await send("session", {})
        expect([replay.status, missing.status]).toEqual([403, 403])
        await Promise.all([replay.text(), missing.text()])
        cutoff = await speech.observeNextCutoff(expired.sessionId)
        expired.relay.send({ t: "hello", token: expired.token, errorReasons: true, extend: true })
        const frames = await Promise.race([expired.relay.until((frame) => frame.kind === "close" || (frame.kind === "text" && frame.frame.t === "ready")),
          once(signal, "abort").then(() => { throw new Error("Timed out waiting for the expired speech relay") })])
        expect(cutoff.mark?.committedAt).toBeLessThan(cutoff.at)
        expect(cutoff.mark?.returnedAt).toBeGreaterThanOrEqual(cutoff.at)
        expect(frames).toEqual([{ kind: "text", frame: { t: "error", code: "unavailable" } }, { kind: "close", code: 1008 }])
        expect(speech.voice.connections).toHaveLength(2)
        const receiptKeys = await speech.receiptKeys(expired.sessionId)
        expect(receiptKeys).toHaveLength(2)
        const unsent = ["free", JSON.stringify({ kind: "known", actual: 0 })]
        await expect.poll(() => Promise.all(receiptKeys.map(speech.receiptState))).toEqual([unsent, unsent])
      } finally {
        expired.relay.close()
        await cutoff?.restore()
      }
      const json = (body: object) => ({ method: "POST", headers: speech.headers, body: JSON.stringify(body), signal })
      await speech.withDispatchedReceipt(async () => {
        const chat = await fetch(`${url}/api/v1/chat/completions`, json({ model: "test-chat", stream: true, messages: [{ role: "user", content: "Hello" }] }))
        expect(chat.status).toBe(200)
        expect(await chat.text()).toContain("data: [DONE]")
      })
      await speech.withDispatchedReceipt(async () => {
        const audio = await fetch(`${url}/api/v1/voice/tts`, json({ text: "Read this aloud" }))
        expect(audio.status).toBe(200)
        expect(new Uint8Array(await audio.arrayBuffer())).toEqual(synthesizedAudio)
      })
      for (const body of [recordingForm({}), recordingForm({}, "audio/ogg", opus)]) {
        await speech.withDispatchedReceipt(async () => {
          const heard = await transcribe(body)
          expect(heard.status).toBe(200)
          expect(await heard.text()).toContain(spokenTranscript)
        })
      }
      const readEnd = (session: Awaited<ReturnType<typeof open>>) => Promise.race([
        session.relay.until((frame) => frame.kind === "close"),
        once(signal, "abort").then(() => { throw new Error("Timed out waiting for the refused speech relay") }),
      ])
      const ended = await open({ consent: true })
      try {
        const before = speech.voice.connections.length
        const revoked = await send(`session/${ended.sessionId}/revoke`, {})
        expect([revoked.status, await revoked.json()]).toEqual([200, { revoked: true }])
        ended.relay.send({ t: "hello", token: ended.token, errorReasons: true, extend: true })
        expect.soft({ frames: await readEnd(ended), connections: speech.voice.connections.length - before, receipts: await speech.receiptKeys(ended.sessionId) }).toEqual({
          frames: [{ kind: "text", frame: { t: "error", code: "closed" } }, { kind: "close", code: 4410 }],
          connections: 0,
          receipts: [],
        })
      } finally { ended.relay.close() }
      const signedOut = await open({ consent: true })
      try {
        const before = speech.voice.connections.length
        expect(await speech.signOut()).toBe(204)
        const revoked = await fetch(`${url}/api/v1/models`, { headers: speech.headers, signal })
        expect(revoked.status).toBe(401)
        await revoked.text()
        signedOut.relay.send({ t: "hello", token: signedOut.token, errorReasons: true, extend: true })
        expect({ frames: await readEnd(signedOut), connections: speech.voice.connections.length - before, receipts: await speech.receiptKeys(signedOut.sessionId) }).toEqual({
          frames: [{ kind: "text", frame: { t: "error", code: "unauthorized" } }, { kind: "close", code: 4401 }],
          connections: 0,
          receipts: [],
        })
      } finally { signedOut.relay.close() }
    })
  }),
)

vitestTest('concurrent public issuers retain lost work and reconcile each paid attempt (spec/cloud/shared/metering.md, "Public provider work consumes one locally held permit from a bounded shared reservation")', async () => {
  const runtime = ManagedRuntime.make(storeLayer({ kind: "pglite", file: undefined }))
  try {
    const schema = await readFile(path.join(packageDir, "src/store/migrations/0134_public_inference_capacity.sql"), "utf8")
    await runtime.runPromise(Effect.flatMap(Store, (store) => store.transaction((tx) => tx.script(schema))))
    const env = { PUBLIC_INFERENCE_EXPOSURE_LIMITS: JSON.stringify({ globalMicros: 300, accountMicros: 250, providers: { vendor: 300 },
      maximumPerCallMicros: { vendor: { "chat/paid": 100 } }, reportedTokenPrices: { vendor: { "chat/paid": { inputPer1K: 100, outputPer1K: 100 } } } }) }
    requirePublicInferenceCapacity(env)
    const issuers = ["first-region", "second-region", "restarted"].map((process) => {
      const issuer = publicInferenceCapacity(env, process, runtime.runPromise)
      if (!issuer) throw new Error("Public issuer was not installed")
      return issuer
    })
    const remaining = 60_000 - Date.now() % 60_000
    if (remaining < 10_000) await Effect.runPromise(Effect.sleep(remaining + 1))
    const checkedAt = Date.now()
    const expiresAt = checkedAt + 60_000
    const pending: Array<() => Promise<void>> = []
    const grantFor = (owner: string): ObservedInferenceGrant => ({
      caller: { kind: "deviceKey", userId: owner, organizationId: owner, grantKey: owner, credentialScope: "test", expiresAt },
      checkedAt, expiresAt, prices: [], planKey: "Free", inference: "CreditsOnly", speech: "CreditsOnly",
      clefFunding: { tag: "BaseDecisionFunding" }, deviceClientId: null, speechUsageDay: 0,
    })
    const take = (region: number, owner: string) =>
      issuers[region].take(grantFor(owner), { provider: "vendor", operation: "chat/paid" }, Date.now(), (start) => pending.push(start))
    const drain = async () => { while (pending.length) await Promise.all(pending.splice(0).map((start) => start())) }
    const total = async () => {
      const rows = await runtime.runPromise(Effect.flatMap(Store, (store) => store.transaction((tx) => tx.query("SELECT reserved::integer AS amount FROM public_inference_capacity WHERE scope='stage'"))))
      return rows[0]?.amount ?? 0
    }
    expect([take(0, "alice"), take(1, "bob")].every((result) => "_tag" in result)).toBe(true)
    expect(await total()).toBe(0)
    await drain()
    const permits = [take(0, "alice"), take(1, "bob"), take(0, "alice"), take(1, "bob")].filter((result) => "id" in result)
    expect(new Set(permits.map(({ id }) => id)).size).toBe(3)
    expect(await total()).toBe(300)
    expect(take(2, "alice")).toHaveProperty("_tag", "Refused")
    await drain()
    expect(take(2, "alice")).toHaveProperty("_tag", "Refused")
    const receipt = { prompt_tokens: 100, completion_tokens: 100 }
    permits[0].reportTokens(receipt)
    expect(await total()).toBe(300)
    await drain()
    expect(await total()).toBe(220)
    await runtime.runPromise(Effect.flatMap(Store, (store) => store.transaction((tx) => reconcilePublicPermit(tx, permits[0].id, 10))))
    permits[0].reportTokens(receipt)
    await drain()
    expect(await total()).toBe(210)
    let failedRuns = 0
    const failing = publicInferenceCapacity(env, "failing-region", () => {
      failedRuns += 1
      return Promise.reject(new Error("database unavailable"))
    })
    if (!failing) throw new Error("Failing public issuer was not installed")
    const failedPending: Array<() => Promise<void>> = []
    expect(failing.take(grantFor("carol"), { provider: "vendor", operation: "chat/paid" }, Date.now(), (start) => failedPending.push(start)))
      .toHaveProperty("_tag", "Refused")
    await Promise.all(failedPending.splice(0).map((start) => start()))
    expect(failedRuns).toBe(1)
  } finally {
    await runtime.dispose()
  }
})

vitestTest('offline PGlite socket fixture serializes concurrent parameterized queries across connections (spec/cloud/deployment.md, "Story: Serve the deployment from a Worker")', async () => {
  const database = await openBackupDatabase()
  try {
    await database.db.query("INSERT INTO cloud_identity (digest, environment, created_at) VALUES ($1, $2, $3)", [testDatabaseIdentity, "staging", 1])
    let polling = true
    const poll = (async () => {
      while (polling) {
        const result = await database.db.query(
          "SELECT maximum::integer AS maximum, COUNT(*)::integer AS issued FROM public_inference_permits WHERE $1=ANY(scopes) GROUP BY maximum ORDER BY maximum",
          ["org/concurrent-check"],
        )
        expect(result.rows).toEqual([])
      }
    })()
    try {
      await Promise.all(Array.from({ length: 4 }, async () => {
        for (let step = 0; step < 15; step += 1) {
          const client = new Client({ connectionString: database.databaseUrl, connectionTimeoutMillis: 5000, statement_timeout: 15000 })
          try {
            await client.connect()
            const identity = await client.query(
              "SELECT 1 FROM public.cloud_identity WHERE singleton AND digest = $1 AND environment = $2",
              [testDatabaseIdentity, "staging"],
            )
            expect(identity.rowCount).toBe(1)
            await client.query("BEGIN")
            const txCheck = await client.query("SELECT 1 FROM public.cloud_identity WHERE digest = $1", [testDatabaseIdentity])
            expect(txCheck.rowCount).toBe(1)
            await client.query("COMMIT")
          } finally {
            await client.end().catch(() => undefined)
          }
        }
      }))
    } finally {
      polling = false
      await poll
    }
  } finally {
    await database.close()
  }
})
