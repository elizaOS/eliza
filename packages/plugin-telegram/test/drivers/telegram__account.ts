// spec/telegram/account.md, "Story: Sign in to my Telegram user account"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Clock, Effect } from "effect"
import type { Driver, Options } from "../../gen/telegram__account.conformance.ts"
import type { Auth, AuthOutcome, Event, SendOutcome, Trouble } from "../../gen/telegram__account.ts"
import { troubleOf, type QrAnswer, type SentCode, type SignInAnswer, type TelegramUserApi } from "../../src/account/api.vibe"
import { openTelegramAccount, type TelegramAccount } from "../../src/account/service.vibe"

interface PendingCall<A> {
  readonly ticket: number
  readonly kind: "sendCode" | "verifyCode" | "checkPassword" | "qr" | "restore" | "logOut" | "forget"
  readonly resolve: (value: A) => void
  readonly reject: (cause: unknown) => void
  done: Promise<void>
}

interface Session {
  readonly dir: string
  readonly sessionFile: string
  readonly account: TelegramAccount
  readonly clock: Clock.Clock
  now: number
  pending: PendingCall<unknown> | undefined
  holdLogout: boolean
  onPaused: (() => void) | undefined
}

const sessions = new Map<string, Session>()

function makeClock(session: { now: number }): Clock.Clock {
  return {
    currentTimeMillisUnsafe: () => session.now,
    currentTimeMillis: Effect.sync(() => session.now),
    currentTimeNanosUnsafe: () => BigInt(session.now) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(session.now) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(session.now) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(session.now) * 1_000_000n),
    sleep: () => Effect.never,
  }
}

function errorForTrouble(trouble: Trouble, wait: number): { readonly text: string; readonly seconds?: number } {
  switch (trouble) {
    case "FloodWait": return { text: "FLOOD_WAIT_%d", seconds: Math.max(1, Math.round(wait / 1000)) }
    case "InvalidPhone": return { text: "PHONE_NUMBER_INVALID" }
    case "WrongCode": return { text: "PHONE_CODE_INVALID" }
    case "ExpiredCode": return { text: "PHONE_CODE_EXPIRED" }
    case "WrongPassword": return { text: "PASSWORD_HASH_INVALID" }
    case "SessionRevoked": return { text: "SESSION_REVOKED" }
    case "Fine":
    case "Unreachable":
    case "BotRefused":
      return { text: "TIMEOUT" }
  }
}

function runWith<A, E>(session: Session, work: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(Effect.provideService(work, Clock.Clock, session.clock))
}

function runSyncWith<A, E>(session: Session, work: Effect.Effect<A, E>): A {
  return Effect.runSync(Effect.provideService(work, Clock.Clock, session.clock))
}

function currentAuth(session: Session): Auth {
  return runSyncWith(session, session.account.status()).auth
}

function createSession(): Session {
  const dir = mkdtempSync(join(tmpdir(), "tg-acc-drv-"))
  const sessionFile = join(dir, "account-session")
  const session: Session = {
    dir,
    sessionFile,
    account: undefined as never,
    clock: undefined as never,
    now: 0,
    pending: undefined,
    holdLogout: false,
    onPaused: undefined,
  }
  const clock = makeClock(session)
  Object.assign(session, { clock })

  function pauseCall<A>(kind: PendingCall<A>["kind"]): Promise<A> {
    const ticket = currentAuth(session).ticket
    let resolve!: (value: A) => void
    let reject!: (cause: unknown) => void
    const wait = new Promise<A>((res, rej) => { resolve = res; reject = rej })
    session.pending = {
      ticket,
      kind,
      resolve: resolve as (value: unknown) => void,
      reject,
      done: Promise.resolve(),
    }
    const notify = session.onPaused
    session.onPaused = undefined
    notify?.()
    return wait
  }

  const unused = () => Promise.reject(Object.assign(new Error("TIMEOUT"), { text: "TIMEOUT" }))

  const api: TelegramUserApi = {
    sendCode: () => pauseCall<SentCode>("sendCode"),
    resendCode: () => pauseCall<SentCode>("sendCode"),
    signIn: () => pauseCall<SignInAnswer>("verifyCode"),
    checkPassword: () => pauseCall<SignInAnswer>("checkPassword"),
    qr: () => pauseCall<QrAnswer>("qr"),
    cancelLogin: () => Promise.resolve(),
    restore: () => pauseCall<SignInAnswer>("restore"),
    logOut: () => session.holdLogout ? pauseCall<void>("logOut") : Promise.resolve(),
    close: () => Promise.resolve(),
    forget: () => session.holdLogout && currentAuth(session).work === "LoggingOut" ? pauseCall<void>("forget") : Promise.resolve(),
    trouble: troubleOf,
    chats: () => Promise.reject(Object.assign(new Error("SESSION_REVOKED"), { text: "SESSION_REVOKED" })),
    chat: unused,
    chatPhoto: unused,
    messageMedia: unused,
    history: unused,
    search: unused,
    send: unused,
    sendMedia: unused,
    edit: unused,
    remove: unused,
    react: unused,
    forward: unused,
    pin: unused,
    botCallback: unused,
    botCommands: unused,
    requestWebApp: unused,
    markRead: unused,
    mute: unused,
    profile: unused,
    updateMeProfile: unused,
    resolve: unused,
    contacts: unused,
    catchUp: () => Promise.resolve({ pts: 1 }),
    listen: () => Promise.resolve(() => undefined),
  }

  const account = runSyncWith(session, openTelegramAccount({
    api,
    sessionFile,
    publish: () => undefined,
    notices: undefined,
  }))
  Object.assign(session, { account })
  return session
}

function sessionOf(key: string): Session {
  const existing = sessions.get(key)
  if (existing !== undefined) return existing
  const created = createSession()
  sessions.set(key, created)
  return created
}

async function cleanupSession(session: Session): Promise<void> {
  session.holdLogout = false
  if (session.pending !== undefined) {
    const pending = session.pending
    session.pending = undefined
    pending.reject({ text: "TIMEOUT" })
    await pending.done.catch(() => undefined)
  }
  await runWith(session, session.account.close()).catch(() => undefined)
  rmSync(session.dir, { recursive: true, force: true })
}

async function startPaused(session: Session, work: Effect.Effect<unknown, unknown>): Promise<"accepted" | "refused"> {
  let notifyPaused!: () => void
  const paused = new Promise<void>((res) => { notifyPaused = res })
  session.onPaused = notifyPaused
  const beforeTicket = currentAuth(session).ticket
  const running = runWith(session, Effect.result(work))
  const outcome = await Promise.race([
    paused.then(() => "paused" as const),
    running.then((res) => res._tag === "Success" ? "done" as const : "refused" as const),
  ])
  session.onPaused = undefined
  if (outcome === "refused") return "refused"
  if (outcome === "paused" && session.pending !== undefined) {
    session.pending.done = running.then(() => undefined)
    return "accepted"
  }
  return currentAuth(session).ticket > beforeTicket ? "accepted" : "refused"
}

function blockSessionStore(sessionFile: string): () => void {
  const cleanup = `${sessionFile}.cleanup`
  rmSync(sessionFile, { recursive: true, force: true })
  rmSync(cleanup, { recursive: true, force: true })
  mkdirSync(dirname(sessionFile), { recursive: true })
  mkdirSync(sessionFile, { recursive: true })
  return () => {
    rmSync(sessionFile, { recursive: true, force: true })
    rmSync(cleanup, { recursive: true, force: true })
  }
}

async function resolveAuthOutcome(session: Session, pending: PendingCall<unknown>, outcome: AuthOutcome, restore: boolean): Promise<void> {
  if (outcome.tag === "AuthStoreFailed") {
    if (restore) {
      pending.reject({ code: "TELEGRAM_SESSION_NOT_STORED" })
      await pending.done
      return
    }
    const unblock = blockSessionStore(session.sessionFile)
    try {
      pending.resolve({ kind: "user", user: { id: 1, firstName: "Owner" }, session: "sess-1" } satisfies SignInAnswer)
      await pending.done
    } finally {
      unblock()
    }
    return
  }
  const triggersLogout = restore && (
    outcome.tag === "AuthBot" || outcome.tag === "AuthNeeds2fa" ||
    (outcome.tag === "AuthFailed" && outcome.trouble === "SessionRevoked")
  )
  let logoutPaused: Promise<void> | undefined
  if (triggersLogout) {
    session.holdLogout = true
    let notify!: () => void
    logoutPaused = new Promise<void>((res) => { notify = res })
    session.onPaused = notify
  }
  switch (outcome.tag) {
    case "AuthStoredUser":
      pending.resolve({ kind: "user", user: { id: outcome.account, firstName: "Owner" }, session: `sess-${outcome.account}` } satisfies SignInAnswer)
      break
    case "AuthNeeds2fa":
      pending.resolve({ kind: "password", hint: "hint" } satisfies SignInAnswer)
      break
    case "AuthBot":
      pending.resolve({ kind: "bot" } satisfies SignInAnswer)
      break
    case "AuthFailed":
      pending.reject(errorForTrouble(outcome.trouble, outcome.wait))
      break
  }
  if (logoutPaused !== undefined) {
    await Promise.race([logoutPaused, pending.done])
    session.onPaused = undefined
    if (session.pending !== undefined) session.pending.done = pending.done
    return
  }
  await pending.done
}

export const driver: Driver<Auth> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const session of sessions.values()) await cleanupSession(session)
    sessions.clear()
  },
  async [Symbol.asyncDispose]() {
    for (const session of sessions.values()) await cleanupSession(session)
    sessions.clear()
  },
  async dispatch(key: string, event: Event) {
    const session = sessionOf(key)
    const state = currentAuth(session)
    switch (event.type) {
      case "openSignIn": {
        const res = await runWith(session, Effect.result(session.account.openSignIn()))
        return res._tag === "Success" ? "accepted" : "refused"
      }
      case "sendCode": {
        if (state.stage !== "PhoneEntry") return "refused"
        session.now = event.now
        return startPaused(session, session.account.signIn({ kind: "phone", phone: event.phone }))
      }
      case "resendCode": {
        if (state.stage !== "CodePending") return "refused"
        session.now = event.now
        return startPaused(session, session.account.signIn({ kind: "resend" }))
      }
      case "codeSent": {
        if (state.work !== "SendingCode" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "sendCode" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.now = event.now
        const sendOutcome: SendOutcome = event.sendOutcome
        if (sendOutcome.tag === "CodeDelivered") {
          pending.resolve({ delivery: "app", length: 5, resendAfterSeconds: Math.max(0, Math.round(sendOutcome.resendAfter / 1000)) } satisfies SentCode)
        } else {
          pending.reject(errorForTrouble(sendOutcome.trouble, sendOutcome.wait))
        }
        await pending.done
        return "accepted"
      }
      case "verifyCode": {
        if (state.stage !== "CodePending") return "refused"
        session.now = event.now
        return startPaused(session, session.account.signIn({ kind: "code", code: "12345" }))
      }
      case "codeVerified": {
        if (state.work !== "VerifyingCode" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "verifyCode" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.now = event.now
        await resolveAuthOutcome(session, pending, event.authOutcome, false)
        return "accepted"
      }
      case "checkPassword": {
        if (state.stage !== "TwoFactorRequired") return "refused"
        session.now = event.now
        return startPaused(session, session.account.signIn({ kind: "password", password: "cloud-pass" }))
      }
      case "passwordChecked": {
        if (state.work !== "CheckingPassword" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "checkPassword" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.now = event.now
        await resolveAuthOutcome(session, pending, event.authOutcome, false)
        return "accepted"
      }
      case "startQr": {
        if (state.stage !== "PhoneEntry" && !(state.stage === "QrPending" && state.qrExpiresAt === 0)) return "refused"
        session.now = event.now
        return startPaused(session, session.account.signIn({ kind: "qr" }))
      }
      case "qrOffered": {
        if (state.work !== "PollingQr" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "qr" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.now = event.now
        pending.resolve({ kind: "qr", url: "tg://login?token=drv", expiresAt: event.expiresAt } satisfies QrAnswer)
        await pending.done
        return "accepted"
      }
      case "checkQr": {
        if (state.stage !== "QrPending" || state.qrExpiresAt <= 0) return "refused"
        session.now = event.now
        return startPaused(session, session.account.signIn({ kind: "qr" }))
      }
      case "qrAnswered": {
        if (state.work !== "PollingQr" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "qr" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.now = event.now
        await resolveAuthOutcome(session, pending, event.authOutcome, false)
        return "accepted"
      }
      case "backToPhone": {
        const res = await runWith(session, Effect.result(session.account.signIn({ kind: "back" })))
        return res._tag === "Success" ? "accepted" : "refused"
      }
      case "revoked": {
        if (state.stage !== "Authenticated" || state.work !== "Idle" || state.credentialRev !== event.credentialRev) return "refused"
        session.holdLogout = true
        return startPaused(session, session.account.chats({ filter: "all", folderId: 0, query: "", cursor: "", limit: 1 }))
      }
      case "signOut": {
        if (state.stage !== "Authenticated" || state.work !== "Idle") return "refused"
        session.holdLogout = true
        return startPaused(session, session.account.signOut())
      }
      case "loggedOut": {
        if (state.work !== "LoggingOut" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || (pending.kind !== "logOut" && pending.kind !== "forget") || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.holdLogout = false
        pending.resolve(undefined)
        await pending.done
        return "accepted"
      }
      case "beginRestore": {
        if (state.stage !== "SignedOut" || state.work !== "Idle") return "refused"
        if (!existsSync(session.sessionFile)) {
          mkdirSync(dirname(session.sessionFile), { recursive: true })
          writeFileSync(session.sessionFile, "stored-session", { mode: 0o600 })
        }
        return startPaused(session, session.account.restore())
      }
      case "restored": {
        if (state.work !== "Restoring" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "restore" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        await resolveAuthOutcome(session, pending, event.authOutcome, true)
        return "accepted"
      }
    }
  },
  observe(key: string) {
    return currentAuth(sessionOf(key))
  },
}

export const options: Options<Auth> = {
  keys: ["acc-a", "acc-b"],
  walks: 200,
}
