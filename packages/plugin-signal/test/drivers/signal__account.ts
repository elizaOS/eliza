// spec/signal/account.md, "Story: Create, link, manage and migrate my Signal account safely"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Clock, Effect } from "effect"
import type { SignalDevice } from "@elizaos/plugin-signal-client"
import type { Driver, Options } from "../../gen/signal__account.conformance.ts"
import type { Account, Actor, AuthOutcome, CodeOutcome, Event, Trouble } from "../../gen/signal__account.ts"
import {
  troubleOf,
  type SignalAuthResult,
  type SignalCodeDelivery,
  type SignalQrProvisioning,
  type SignalTransferStartResult,
  type SignalUserApi,
} from "../../src/account/api.vibe"
import { openSignalAccount, type SignalAccount } from "../../src/account/service.vibe"

type PendingKind =
  | "submitPhone" | "submitCaptcha" | "verifyCode" | "registerIdentity" | "profilePin"
  | "linkQr" | "finishLink" | "companionLink" | "unlinkDevice"
  | "migratePin" | "transferStart" | "transferApply" | "importBackup"
  | "restore" | "forget"

interface PendingCall<A> {
  readonly ticket: number
  readonly opId: number
  readonly kind: PendingKind
  readonly resolve: (value: A) => void
  readonly reject: (cause: unknown) => void
  done: Promise<void>
}

interface Session {
  readonly dir: string
  readonly sessionFile: string
  readonly account: SignalAccount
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

function errorForTrouble(trouble: Trouble, wait: number): { readonly code: string; readonly retryAfter?: number } {
  switch (trouble) {
    case "FloodWait": return { code: "FLOOD_WAIT", retryAfter: Math.max(1, Math.round(wait / 1000)) }
    case "InvalidPhone": return { code: "INVALID_PHONE" }
    case "CaptchaRequired": return { code: "CAPTCHA_REQUIRED" }
    case "WrongCode": return { code: "WRONG_CODE" }
    case "ExpiredCode": return { code: "EXPIRED_CODE" }
    case "PinMismatch": return { code: "PIN_MISMATCH" }
    case "PinLocked": return { code: "PIN_LOCKED" }
    case "BackupCorrupt": return { code: "BACKUP_CORRUPT" }
    case "TransferSasMismatch": return { code: "TRANSFER_SAS_MISMATCH" }
    case "SessionRevoked": return { code: "SESSION_REVOKED" }
    default: return { code: "UNREACHABLE" }
  }
}

function makeAuthResult(mode: "PrimaryDevice" | "LinkedDevice", deviceId: number, linkedCount: number): SignalAuthResult {
  const linkedDevices: SignalDevice[] = [
    { deviceId: 1, name: "Primary", createdAt: 1, lastSeenAt: 1, isPrimary: true },
    ...Array.from({ length: Math.max(0, linkedCount) }, (_, idx) => ({
      deviceId: idx + 2,
      name: `Linked ${idx + 2}`,
      createdAt: 1,
      lastSeenAt: 1,
      isPrimary: false,
    })),
  ]
  return {
    session: `sig-sess-${mode}-${deviceId}`,
    profile: { aci: "aci:owner", phone: "+15550100", displayName: "Owner", deviceId, deviceName: "Alpha", mode, regLock: false },
    linkedDevices: mode === "PrimaryDevice" ? linkedDevices : [{ deviceId, name: "Linked", createdAt: 1, lastSeenAt: 1, isPrimary: false }],
  }
}

function runWith<A, E>(session: Session, work: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(Effect.provideService(work, Clock.Clock, session.clock))
}

function runSyncWith<A, E>(session: Session, work: Effect.Effect<A, E>): A {
  return Effect.runSync(Effect.provideService(work, Clock.Clock, session.clock))
}

function currentAuth(session: Session): Account {
  return runSyncWith(session, session.account.authState())
}

function blockSessionStore(sessionFile: string): () => void {
  rmSync(sessionFile, { recursive: true, force: true })
  rmSync(`${sessionFile}.tmp`, { recursive: true, force: true })
  mkdirSync(dirname(sessionFile), { recursive: true })
  mkdirSync(sessionFile, { recursive: true })
  return () => {
    rmSync(sessionFile, { recursive: true, force: true })
    rmSync(`${sessionFile}.tmp`, { recursive: true, force: true })
  }
}

function createSession(): Session {
  const dir = mkdtempSync(join(tmpdir(), "sig-acc-drv-"))
  const sessionFile = join(dir, "signal-session")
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

  function pauseCall<A>(kind: PendingKind, opId = 0): Promise<A> {
    const ticket = currentAuth(session).ticket
    let resolve!: (value: A) => void
    let reject!: (cause: unknown) => void
    const wait = new Promise<A>((res, rej) => { resolve = res; reject = rej })
    session.pending = {
      ticket,
      opId,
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

  const unused = () => Promise.reject(Object.assign(new Error("UNREACHABLE"), { code: "UNREACHABLE" }))

  const api: SignalUserApi = {
    registerStart: () => pauseCall<SignalCodeDelivery>("submitPhone"),
    registerCaptcha: () => pauseCall<SignalCodeDelivery>("submitCaptcha"),
    registerResend: () => pauseCall<SignalCodeDelivery>("submitPhone"),
    registerVerify: () => pauseCall<void>("verifyCode"),
    registerIdentity: () => pauseCall<void>("registerIdentity"),
    saveProfilePin: () => pauseCall<SignalAuthResult>("profilePin"),
    startLinkQr: () => pauseCall<SignalQrProvisioning>("linkQr"),
    pollProvisioning: () => Promise.resolve(true),
    finishLink: () => pauseCall<SignalAuthResult>("finishLink"),
    listDevices: () => Promise.resolve([]),
    sendProvisionEnvelope: () => pauseCall<readonly SignalDevice[]>("companionLink", currentAuth(session).companionOp.id),
    unlinkDevice: () => pauseCall<readonly SignalDevice[]>("unlinkDevice", currentAuth(session).unlinkOp.id),
    submitSvr2Pin: (_pin, _phone) => pauseCall<SignalAuthResult>("migratePin"),
    startTransferSession: () => pauseCall<SignalTransferStartResult>("transferStart"),
    applyTransfer: () => pauseCall<SignalAuthResult>("transferApply"),
    abortTransfer: () => Promise.resolve(),
    importBackup: () => pauseCall<SignalAuthResult>("importBackup"),
    restore: () => pauseCall<SignalAuthResult>("restore"),
    cancelOnboarding: () => Promise.resolve(),
    signOut: () => Promise.resolve(),
    close: () => Promise.resolve(),
    forget: () => session.holdLogout && currentAuth(session).work === "LoggingOut" ? pauseCall<void>("forget") : Promise.resolve(),
    trouble: troubleOf,
    chats: () => Promise.reject(Object.assign(new Error("SESSION_REVOKED"), { code: "SESSION_REVOKED" })),
    chat: unused,
    createChat: unused,
    pinChat: unused,
    muteChat: unused,
    archiveChat: unused,
    respondRequest: unused,
    setDisappearing: unused,
    history: unused,
    search: unused,
    send: unused,
    reply: unused,
    react: unused,
    edit: unused,
    remove: unused,
    markRead: unused,
    sendTyping: unused,
    uploadAttachment: unused,
    getAttachment: unused,
    createGroup: unused,
    updateGroup: unused,
    addGroupMembers: unused,
    removeGroupMember: unused,
    leaveGroup: unused,
    safetyNumber: unused,
    verifySafetyNumber: unused,
    catchUp: () => Promise.resolve({ point: 1 }),
    listen: () => Promise.resolve(() => undefined),
  }

  const account = runSyncWith(session, openSignalAccount({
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
    pending.reject({ code: "UNREACHABLE" })
    await pending.done.catch(() => undefined)
  }
  await runWith(session, session.account.close()).catch(() => undefined)
  rmSync(session.dir, { recursive: true, force: true })
}

async function startPaused(session: Session, work: Effect.Effect<unknown, unknown>): Promise<"accepted" | "refused"> {
  let notifyPaused!: () => void
  const paused = new Promise<void>((res) => { notifyPaused = res })
  session.onPaused = notifyPaused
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
  return "accepted"
}

function resolveCodeOutcome(pending: PendingCall<unknown>, outcome: CodeOutcome): void {
  if (outcome.tag === "CodeSent") {
    pending.resolve({ sessionId: "sess-drv", resendAfterSeconds: Math.max(0, Math.round(outcome.resendAfter / 1000)), needsCaptcha: false } satisfies SignalCodeDelivery)
  } else if (outcome.tag === "CodeNeedsCaptcha") {
    pending.resolve({ sessionId: "sess-drv", resendAfterSeconds: 0, needsCaptcha: true } satisfies SignalCodeDelivery)
  } else {
    pending.reject(errorForTrouble(outcome.trouble, outcome.wait))
  }
}

async function resolveAuthOutcome(session: Session, pending: PendingCall<unknown>, outcome: AuthOutcome, restore: boolean): Promise<void> {
  if (outcome.tag === "AuthStoreFailed") {
    if (restore) {
      pending.reject({ code: "SIGNAL_SESSION_NOT_STORED" })
      await pending.done
      return
    }
    const unblock = blockSessionStore(session.sessionFile)
    try {
      pending.resolve(makeAuthResult("PrimaryDevice", 1, 0))
      await pending.done
    } finally {
      unblock()
    }
    return
  }
  const triggersLogout = restore && outcome.tag === "AuthFailed" && outcome.trouble === "SessionRevoked"
  let logoutPaused: Promise<void> | undefined
  if (triggersLogout) {
    session.holdLogout = true
    let notify!: () => void
    logoutPaused = new Promise<void>((res) => { notify = res })
    session.onPaused = notify
  }
  if (outcome.tag === "AuthReady") {
    const mode = outcome.mode === "LinkedDevice" ? "LinkedDevice" : "PrimaryDevice"
    pending.resolve(makeAuthResult(mode, outcome.deviceId, outcome.linkedDevices))
  } else {
    pending.reject(errorForTrouble(outcome.trouble, outcome.wait))
  }
  if (logoutPaused !== undefined) {
    await Promise.race([logoutPaused, pending.done])
    session.onPaused = undefined
    if (session.pending !== undefined) session.pending.done = pending.done
    return
  }
  await pending.done
}

async function runSyncStep(session: Session, work: Effect.Effect<unknown, unknown>): Promise<"accepted" | "refused"> {
  const res = await runWith(session, Effect.result(work))
  return res._tag === "Success" ? "accepted" : "refused"
}

export const driver: Driver<Account> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const session of sessions.values()) await cleanupSession(session)
    sessions.clear()
  },
  async [Symbol.asyncDispose]() {
    for (const session of sessions.values()) await cleanupSession(session)
    sessions.clear()
  },
  async dispatch(key: string, event: Event, by?: unknown) {
    const session = sessionOf(key)
    const actor = by as Actor | undefined
    const state = currentAuth(session)
    switch (event.type) {
      case "openOnboarding":
        return actor === "Owner" ? runSyncStep(session, session.account.openOnboarding()) : "refused"
      case "choosePrimary":
        return actor === "Owner" ? runSyncStep(session, session.account.choosePrimary()) : "refused"
      case "chooseLinked":
        return actor === "Owner" ? runSyncStep(session, session.account.chooseLinked()) : "refused"
      case "chooseMigrate":
        return actor === "Owner" ? runSyncStep(session, session.account.chooseMigrate(event.method)) : "refused"
      case "cancelOnboarding":
        return actor === "Owner" ? runSyncStep(session, session.account.cancelOnboarding()) : "refused"
      case "submitPhone":
        if (actor !== "Owner") return "refused"
        session.now = event.now
        return startPaused(session, session.account.submitPhone(event.phone, event.transport))
      case "resendCode":
        if (actor !== "Owner") return "refused"
        session.now = event.now
        return startPaused(session, session.account.resendCode(event.transport))
      case "phoneSubmitted": {
        if (actor !== "Service" || state.work !== "RequestingCode" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "submitPhone" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.now = event.now
        resolveCodeOutcome(pending, event.codeOutcome)
        await pending.done
        return "accepted"
      }
      case "submitCaptcha":
        if (actor !== "Owner") return "refused"
        session.now = event.now
        return startPaused(session, session.account.registerCaptcha(event.token))
      case "captchaSubmitted": {
        if (actor !== "Service" || state.work !== "SubmittingCaptcha" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "submitCaptcha" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.now = event.now
        resolveCodeOutcome(pending, event.codeOutcome)
        await pending.done
        return "accepted"
      }
      case "verifyCode":
        if (actor !== "Owner") return "refused"
        session.now = event.now
        return startPaused(session, session.account.registerVerify(event.code))
      case "codeVerified": {
        if (actor !== "Service" || state.work !== "VerifyingCode" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "verifyCode" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.now = event.now
        if (event.verifyOutcome.tag === "CodeAccepted") {
          let regPaused!: () => void
          const nextPause = new Promise<void>((res) => { regPaused = res })
          session.onPaused = regPaused
          pending.resolve(undefined)
          await Promise.race([nextPause, pending.done])
          session.onPaused = undefined
          const nextPending = session.pending as PendingCall<unknown> | undefined
          if (nextPending !== undefined) nextPending.done = pending.done
          return "accepted"
        }
        pending.reject(errorForTrouble(event.verifyOutcome.trouble, event.verifyOutcome.wait))
        await pending.done
        return "accepted"
      }
      case "registrationCompleted": {
        if (actor !== "Service" || state.work !== "Registering" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "registerIdentity" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.now = event.now
        if (event.ok) pending.resolve(undefined)
        else pending.reject({ code: "UNREACHABLE" })
        await pending.done
        return "accepted"
      }
      case "setupProfilePin":
        if (actor !== "Owner") return "refused"
        session.now = event.now
        return startPaused(session, session.account.registerProfilePin(event.displayName, event.pin, event.regLock))
      case "profilePinSaved": {
        if (actor !== "Service" || state.work !== "SavingProfilePin" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "profilePin" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.now = event.now
        await resolveAuthOutcome(session, pending, event.authOutcome, false)
        return "accepted"
      }
      case "startLinkQr":
        if (actor !== "Owner") return "refused"
        session.now = event.now
        return startPaused(session, session.account.beginLinkQr(event.deviceName))
      case "provisioningReceived": {
        if (actor !== "Service" || state.work !== "PollingProvisioning" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "linkQr" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.now = event.now
        if (event.ok) pending.resolve({ provisioningUuid: "u1", provisioningUri: "sgnl://linkdevice?uuid=u1&pub_key=k1", expiresAt: event.now + 300000 } satisfies SignalQrProvisioning)
        else pending.reject({ code: "UNREACHABLE" })
        await pending.done
        return "accepted"
      }
      case "confirmLinkDeviceName":
        if (actor !== "Owner") return "refused"
        session.now = event.now
        return startPaused(session, session.account.confirmLink(event.deviceName))
      case "linkFinished": {
        if (actor !== "Service" || state.work !== "FinishingLink" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "finishLink" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.now = event.now
        await resolveAuthOutcome(session, pending, event.authOutcome, false)
        return "accepted"
      }
      case "stageCompanionLink":
        return actor === "Owner" ? runSyncStep(session, session.account.stageCompanionLink(event.uri)) : "refused"
      case "confirmCompanionLink":
        return actor === "Owner" ? startPaused(session, session.account.confirmCompanionLink()) : "refused"
      case "dismissCompanionLink":
        return actor === "Owner" ? runSyncStep(session, session.account.dismissCompanionLink()) : "refused"
      case "companionLinkAnswered": {
        if (actor !== "Service" || state.work !== "LinkingCompanion" || state.companionOp.id !== event.id) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "companionLink" || pending.opId !== event.id) return "refused"
        session.pending = undefined
        if (event.ok && event.known) pending.resolve([])
        else pending.reject({ code: event.known ? "INVALID_LINK_URI" : "UNREACHABLE" })
        await pending.done
        return "accepted"
      }
      case "stageUnlinkDevice":
        return actor === "Owner" ? runSyncStep(session, session.account.stageUnlinkDevice(event.targetDeviceId)) : "refused"
      case "confirmUnlinkDevice":
        return actor === "Owner" ? startPaused(session, session.account.confirmUnlinkDevice()) : "refused"
      case "dismissUnlinkDevice":
        return actor === "Owner" ? runSyncStep(session, session.account.dismissUnlinkDevice()) : "refused"
      case "unlinkAnswered": {
        if (actor !== "Service" || state.work !== "UnlinkingDevice" || state.unlinkOp.id !== event.id) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "unlinkDevice" || pending.opId !== event.id) return "refused"
        session.pending = undefined
        if (event.ok && event.known) pending.resolve([])
        else pending.reject({ code: event.known ? "REFUSED" : "UNREACHABLE" })
        await pending.done
        return "accepted"
      }
      case "submitMigratePin":
        if (actor !== "Owner") return "refused"
        session.now = event.now
        return startPaused(session, session.account.migrateSvrPin(event.pin))
      case "startDeviceTransfer":
        if (actor !== "Owner") return "refused"
        session.now = event.now
        return startPaused(session, session.account.startDeviceTransfer())
      case "transferSasReady": {
        if (actor !== "Service" || state.stage !== "MigrateDeviceTransfer" || state.work !== "StartingTransfer" || state.ticket !== event.ticket || state.sasPending) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "transferStart" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.now = event.now
        pending.resolve({ transferId: "xfer-1", sasCode: "123456", qrUri: "sgnl://transfer" } satisfies SignalTransferStartResult)
        await pending.done
        return "accepted"
      }
      case "confirmTransferSas":
        if (actor !== "Owner") return "refused"
        session.now = event.now
        return event.matched
          ? startPaused(session, session.account.migrateConfirmSas(true))
          : runSyncStep(session, session.account.migrateConfirmSas(false))
      case "importBackup":
        if (actor !== "Owner") return "refused"
        session.now = event.now
        return startPaused(session, session.account.migrateImportBackup(event.passphrase, "cGF5bG9hZA==", "bWFj"))
      case "migrationFinished": {
        if (actor !== "Service" || state.ticket !== event.ticket) return "refused"
        if (state.work !== "Migrating" && !(state.work === "StartingTransfer" && event.authOutcome.tag !== "AuthReady")) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.ticket !== event.ticket) return "refused"
        if (pending.kind !== "migratePin" && pending.kind !== "transferStart" && pending.kind !== "transferApply" && pending.kind !== "importBackup") return "refused"
        session.pending = undefined
        session.now = event.now
        if (pending.kind === "transferStart") {
          const err = event.authOutcome.tag === "AuthFailed"
            ? errorForTrouble(event.authOutcome.trouble, event.authOutcome.wait)
            : event.authOutcome.tag === "AuthStoreFailed"
              ? { code: "SIGNAL_SESSION_NOT_STORED" }
              : { code: "UNREACHABLE" }
          pending.reject(err)
          await pending.done
          return "accepted"
        }
        await resolveAuthOutcome(session, pending, event.authOutcome, false)
        return "accepted"
      }
      case "beginRestore":
        if (actor !== "Service" || state.stage !== "SignedOut" || state.work !== "Idle") return "refused"
        if (!existsSync(session.sessionFile)) {
          mkdirSync(dirname(session.sessionFile), { recursive: true })
          writeFileSync(session.sessionFile, "stored-signal-session", { mode: 0o600 })
        }
        return startPaused(session, session.account.restore())
      case "restored": {
        if (actor !== "Service" || state.work !== "Restoring" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "restore" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        await resolveAuthOutcome(session, pending, event.authOutcome, true)
        return "accepted"
      }
      case "revoked":
        if (actor !== "Service" || state.stage !== "Authenticated" || state.work !== "Idle" || state.credentialRev !== event.credentialRev) return "refused"
        session.holdLogout = true
        return startPaused(session, session.account.chats({ filter: "all", query: "", cursor: "", limit: 1 }))
      case "signOut":
        if (actor !== "Owner" || state.stage !== "Authenticated" || state.work !== "Idle") return "refused"
        session.holdLogout = true
        return startPaused(session, session.account.signOut())
      case "loggedOut": {
        if (actor !== "Service" || state.work !== "LoggingOut" || state.ticket !== event.ticket) return "refused"
        const pending = session.pending
        if (pending === undefined || pending.kind !== "forget" || pending.ticket !== event.ticket) return "refused"
        session.pending = undefined
        session.holdLogout = false
        pending.resolve(undefined)
        await pending.done
        return "accepted"
      }
    }
  },
  observe(key: string) {
    return currentAuth(sessionOf(key))
  },
}

export const options: Options<Account> = {
  keys: ["sig-acc-a", "sig-acc-b"],
  walks: 200,
}
