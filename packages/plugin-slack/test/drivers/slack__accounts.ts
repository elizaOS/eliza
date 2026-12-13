// spec/slack/accounts.md, "Story: Connect my Slack account in each of my workspaces"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Clock, Effect, Layer } from "effect"
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http"
import type { Driver, Options } from "../../gen/slack__accounts.conformance.ts"
import type { Event, SlackAccounts, SlackAccountsEffect } from "../../gen/slack__accounts.ts"
import { slackUserAccounts, type SlackUserAccounts } from "../../src/user/accounts.vibe"
import { SlackTokenEnded, SlackTokenExpired } from "../../src/user/web.vibe"

interface Observed {
  readonly exchanging: readonly number[]
  readonly teams: readonly number[]
  readonly userOf: Readonly<Record<number, number>>
  readonly credentialOf: Readonly<Record<number, number>>
  readonly credentials: number
}

interface Deferred<A> {
  readonly promise: Promise<A>
  readonly resolve: (value: A) => void
}

type OAuthDecision =
  | { readonly kind: "failed" }
  | { readonly kind: "refused"; readonly tokenPrefix: string }
  | { readonly kind: "granted"; readonly team: number; readonly user: number }

interface PendingExchange {
  readonly nonce: number
  readonly release: (decision: OAuthDecision) => void
  readonly done: Promise<void>
}

interface AccountsInstance {
  readonly dir: string
  readonly accounts: SlackUserAccounts
  readonly clock: Clock.Clock
  readonly spentNonces: Set<number>
  readonly waitingStates: Map<number, { readonly state: string; readonly at: number }>
  readonly exchanging: Map<number, PendingExchange>
  readonly tokenIdentity: Map<string, { readonly team: number; readonly user: number }>
  readonly onOAuthEntered: Map<string, (callback: string) => void>
  readonly pendingOAuthByCode: Map<string, { readonly nonce: number; readonly gate: Deferred<OAuthDecision>; readonly done: Promise<void> }>
  nowSec: number
  nextToken: number
  maxCredential: number
  lastOutput: SlackAccountsEffect[]
}

const instances = new Map<string, AccountsInstance>()
// Events set the OAuth clock. Request deadlines still need a real, interruptible timer.
const timers = Effect.runSync(Clock.Clock)

const deferred = <A>(): Deferred<A> => Promise.withResolvers<A>()

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function decodeForm(request: HttpClientRequest.HttpClientRequest): Record<string, string> {
  if (request.body._tag !== "Uint8Array") return {}
  return Object.fromEntries(new URLSearchParams(new TextDecoder().decode(request.body.body)))
}

async function createInstance(): Promise<AccountsInstance> {
  const dir = mkdtempSync(join(tmpdir(), "slack-accounts-driver-"))
  const holder: { current?: AccountsInstance } = {}

  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => (holder.current?.nowSec ?? 0) * 1000,
    currentTimeMillis: Effect.sync(() => (holder.current?.nowSec ?? 0) * 1000),
    currentTimeNanosUnsafe: () => BigInt(holder.current?.nowSec ?? 0) * 1_000_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(holder.current?.nowSec ?? 0) * 1_000_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(holder.current?.nowSec ?? 0) * 1_000_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(holder.current?.nowSec ?? 0) * 1_000_000_000n),
    sleep: (duration) => timers.sleep(duration),
  }

  const http = Layer.succeed(HttpClient.HttpClient, HttpClient.make((request, url) => Effect.promise(async () => {
    const instance = holder.current!
    const method = url.pathname.replace(/^\/api\//, "")
    const fields = decodeForm(request)
    if (method === "oauth.v2.access") {
      if (fields.grant_type === "refresh_token") {
        instance.nextToken += 1
        return HttpClientResponse.fromWeb(request, jsonResponse({
          ok: true,
          access_token: `xoxp-rotated-${instance.nextToken}`,
          refresh_token: `xoxe-refresh-${instance.nextToken}`,
          expires_in: 3600,
        }))
      }
      const code = fields.code ?? ""
      const callback = fields.redirect_uri ?? ""
      const pending = instance.pendingOAuthByCode.get(code)
      const notify = instance.onOAuthEntered.get(code)
      instance.onOAuthEntered.delete(code)
      if (pending === undefined) {
        return HttpClientResponse.fromWeb(request, jsonResponse({ ok: false, error: "invalid_code" }))
      }
      instance.exchanging.set(pending.nonce, {
        nonce: pending.nonce,
        release: pending.gate.resolve,
        done: pending.done,
      })
      notify?.(callback)
      const decision = await pending.gate.promise
      instance.pendingOAuthByCode.delete(code)
      if (decision.kind === "failed") {
        return HttpClientResponse.fromWeb(request, jsonResponse({ ok: false, error: "invalid_code" }))
      }
      if (decision.kind === "refused") {
        return HttpClientResponse.fromWeb(request, jsonResponse({
          ok: true,
          team: { id: "T999", name: "Refused" },
          authed_user: { id: "U999", access_token: `${decision.tokenPrefix}refused` },
        }))
      }
      instance.nextToken += 1
      const accessToken = `xoxp-user-${instance.nextToken}`
      const refreshToken = `xoxe-refresh-${instance.nextToken}`
      instance.tokenIdentity.set(accessToken, { team: decision.team, user: decision.user })
      return HttpClientResponse.fromWeb(request, jsonResponse({
        ok: true,
        team: { id: `T${decision.team}`, name: `Team ${decision.team}` },
        authed_user: {
          id: `U${decision.user}`,
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_in: 3600,
        },
      }))
    }
    if (method === "auth.test") {
      const auth = request.headers.authorization ?? ""
      const token = auth.replace(/^Bearer /, "")
      const identity = instance.tokenIdentity.get(token)
      if (identity === undefined) {
        return HttpClientResponse.fromWeb(request, jsonResponse({ ok: false, error: "invalid_auth" }))
      }
      return HttpClientResponse.fromWeb(request, jsonResponse({
        ok: true,
        team_id: `T${identity.team}`,
        user_id: `U${identity.user}`,
        team: `Team ${identity.team}`,
        user: `user-${identity.user}`,
      }))
    }
    if (method === "auth.revoke") {
      return HttpClientResponse.fromWeb(request, jsonResponse({ ok: true, revoked: true }))
    }
    return HttpClientResponse.fromWeb(request, jsonResponse({ ok: false, error: "unknown_method" }, 404))
  })))

  const accounts = await Effect.runPromise(Effect.provideService(
    slackUserAccounts({
      web: { api: "https://slack.test/api/", authorize: "https://slack.test/oauth/v2/authorize", http },
      file: join(dir, "accounts.json"),
      signInRedirects: new Map([["default", "default"], ["compact", "compact"]]),
      settings: () => ({ clientId: "1111.2222", redirectUri: "default" }),
      changed: () => Effect.void,
    }),
    Clock.Clock,
    clock,
  ))

  const instance: AccountsInstance = {
    dir,
    accounts,
    clock,
    spentNonces: new Set(),
    waitingStates: new Map(),
    exchanging: new Map(),
    tokenIdentity: new Map(),
    onOAuthEntered: new Map(),
    pendingOAuthByCode: new Map(),
    nowSec: 0,
    nextToken: 0,
    maxCredential: 0,
    lastOutput: [],
  }
  holder.current = instance
  return instance
}

async function getOrCreate(key: string): Promise<AccountsInstance> {
  const existing = instances.get(key)
  if (existing !== undefined) return existing
  const created = await createInstance()
  instances.set(key, created)
  return created
}

function runClocked<A, E>(instance: AccountsInstance, work: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(Effect.provideService(work, Clock.Clock, instance.clock))
}

async function drain(instance: AccountsInstance): Promise<void> {
  for (const active of [...instance.exchanging.values()]) {
    active.release({ kind: "failed" })
    await active.done
  }
  instance.exchanging.clear()
  instance.pendingOAuthByCode.clear()
  instance.onOAuthEntered.clear()
  rmSync(instance.dir, { recursive: true, force: true })
}

function numberSuffix(id: string): number {
  return Number(id.slice(1))
}

async function observeState(instance: AccountsInstance): Promise<Observed> {
  const listed = await runClocked(instance, instance.accounts.list())
  const teams: number[] = []
  const userOf: Record<number, number> = {}
  const credentialOf: Record<number, number> = {}
  for (const account of listed) {
    const team = numberSuffix(account.teamId)
    const user = numberSuffix(account.userId)
    teams.push(team)
    userOf[team] = user
    credentialOf[team] = account.credential
    if (account.credential > instance.maxCredential) {
      instance.maxCredential = account.credential
    }
  }
  teams.sort((a, b) => a - b)
  const exchanging = [...instance.exchanging.keys()].sort((a, b) => a - b)
  return {
    exchanging,
    teams,
    userOf,
    credentialOf,
    credentials: instance.maxCredential,
  }
}

export const driver: Driver<Observed> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    await Promise.all([...instances.values()].map(drain))
    instances.clear()
  },
  async dispatch(key: string, event: Event) {
    const instance = await getOrCreate(key)
    instance.lastOutput = []
    if (event.type === "beginSignIn") {
      if (event.nonce <= 0 || event.at < 0 || instance.spentNonces.has(event.nonce) || instance.exchanging.has(event.nonce) || instance.waitingStates.has(event.nonce)) {
        return "refused"
      }
      instance.nowSec = event.at
      try {
        const started = await runClocked(instance, instance.accounts.startSignIn(event.callback))
        for (const [keptNonce, entry] of instance.waitingStates) {
          if (event.at >= entry.at + 600) instance.waitingStates.delete(keptNonce)
        }
        instance.waitingStates.set(event.nonce, { state: started.state, at: event.at })
        return "accepted"
      } catch {
        return "refused"
      }
    }
    if (event.type === "codeReturned") {
      const waiting = instance.waitingStates.get(event.nonce)
      if (waiting === undefined) return "refused"
      instance.nowSec = event.at
      const code = `code-${event.nonce}-${event.at}`
      const entered = deferred<string>()
      const gate = deferred<OAuthDecision>()
      const doneDeferred = deferred<void>()
      instance.onOAuthEntered.set(code, entered.resolve)
      instance.pendingOAuthByCode.set(code, { nonce: event.nonce, gate, done: doneDeferred.promise })
      const finished = runClocked(instance, instance.accounts.finishSignIn(code, waiting.state))
        .then(() => undefined, () => undefined)
        .finally(() => {
          instance.exchanging.delete(event.nonce)
          doneDeferred.resolve()
        })
      const outcome = await Promise.race([
        entered.promise.then((callback) => ({ kind: "entered" as const, callback })),
        finished.then(() => ({ kind: "finished" as const })),
      ])
      if (outcome.kind === "entered") {
        instance.waitingStates.delete(event.nonce)
        instance.spentNonces.add(event.nonce)
        instance.lastOutput = [{ tag: "ExchangeSlackCode", nonce: event.nonce, callback: outcome.callback }]
        return "accepted"
      }
      instance.onOAuthEntered.delete(code)
      instance.pendingOAuthByCode.delete(code)
      return "refused"
    }
    if (event.type === "exchangeFailed") {
      const active = instance.exchanging.get(event.nonce)
      if (active === undefined) return "refused"
      active.release({ kind: "failed" })
      await active.done
      return "accepted"
    }
    if (event.type === "granted") {
      const active = instance.exchanging.get(event.nonce)
      if (active === undefined || event.team <= 0 || event.user <= 0 || event.kind !== "SlackUserToken") {
        return "refused"
      }
      active.release({ kind: "granted", team: event.team, user: event.user })
      await active.done
      await observeState(instance)
      return "accepted"
    }
    if (event.type === "grantRefused") {
      const active = instance.exchanging.get(event.nonce)
      if (active === undefined || event.kind === "SlackUserToken") return "refused"
      active.release({ kind: "refused", tokenPrefix: event.kind === "SlackAppToken" ? "xapp-" : "xoxb-" })
      await active.done
      return "accepted"
    }
    if (event.type === "rotated") {
      const listed = await runClocked(instance, instance.accounts.list())
      const found = listed.find((account) => account.teamId === `T${event.team}` && account.credential === event.credential)
      if (found === undefined) return "refused"
      let attempts = 0
      try {
        await runClocked(instance, instance.accounts.withToken(found.accountId, () => {
          attempts += 1
          return attempts === 1 ? Effect.fail(new SlackTokenExpired({ code: "token_expired" })) : Effect.succeed("ok")
        }))
        await observeState(instance)
        return "accepted"
      } catch {
        return "refused"
      }
    }
    if (event.type === "signOut") {
      const listed = await runClocked(instance, instance.accounts.list())
      const found = listed.find((account) => account.teamId === `T${event.team}` && account.credential === event.credential)
      if (found === undefined) return "refused"
      try {
        await runClocked(instance, instance.accounts.signOut(found.accountId))
        instance.lastOutput = [{ tag: "RevokeSlackToken", team: event.team, credential: event.credential }]
        return "accepted"
      } catch {
        return "refused"
      }
    }
    if (event.type === "credentialEnded") {
      const listed = await runClocked(instance, instance.accounts.list())
      const found = listed.find((account) => account.teamId === `T${event.team}` && account.credential === event.credential)
      if (found === undefined) return "refused"
      await runClocked(instance, instance.accounts.withToken(found.accountId, () => Effect.fail(new SlackTokenEnded({ code: "token_revoked" })))).catch(() => undefined)
      return "accepted"
    }
    return "refused"
  },
  async observe(key: string): Promise<Observed> {
    return observeState(await getOrCreate(key))
  },
  observeOutput(key: string): Promise<readonly SlackAccountsEffect[]> {
    const existing = instances.get(key)
    return Promise.resolve(existing?.lastOutput ?? [])
  },
  async [Symbol.asyncDispose]() {
    for (const instance of instances.values()) {
      await drain(instance)
    }
    instances.clear()
  },
}

export const options: Options<Observed> = {
  keys: ["a", "b"],
  view: (state: SlackAccounts): Observed => ({
    exchanging: [...state.exchanging].sort((a, b) => a - b),
    teams: [...state.teams].sort((a, b) => a - b),
    userOf: Object.fromEntries(state.teams.map((team) => [team, state.userOf[team]])),
    credentialOf: Object.fromEntries(state.teams.map((team) => [team, state.credentialOf[team]])),
    credentials: state.credentials,
  }),
}
