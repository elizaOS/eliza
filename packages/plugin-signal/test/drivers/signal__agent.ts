// spec/signal/agent.md, "Story: Control Signal agentically with strict anti-injection boundaries"
import { Clock, Effect } from "effect"
import type { SignalChange, SignalChat, SignalSafetyNumber, SignalStatus } from "@elizaos/plugin-signal-client"
import type { Driver, Options } from "../../gen/signal__agent.conformance.ts"
import type { Actor, AgentSignal, Event } from "../../gen/signal__agent.ts"
import { openSignalAgent, type SignalAgent } from "../../src/account/agent.vibe"
import { SignalAccountRefused, type SignalAccount } from "../../src/account/service.vibe"

interface PendingSend {
  readonly specId: number
  readonly kind: "change" | "void"
  readonly resolve: (value: unknown) => void
  readonly reject: (err: SignalAccountRefused) => void
  done: Promise<void>
}

interface PendingReadBack {
  readonly ticket: number
  readonly resolve: (message: number | undefined) => void
  done: Promise<void>
}

interface ChatMeta {
  readonly postable: boolean
  readonly safetyChanged: boolean
  readonly requestAccepted: boolean
}

interface Session {
  readonly agent: SignalAgent
  readonly clock: Clock.Clock
  readonly chats: Map<string, ChatMeta>
  readonly idMap: Map<number, number>
  readonly reverseIdMap: Map<number, number>
  now: number
  pendingAutoSpecId: number | undefined
  sessionListener: ((signedIn: boolean) => Effect.Effect<void>) | undefined
  pendingSend: PendingSend | undefined
  pendingReadBack: PendingReadBack | undefined
  onSendPaused: (() => void) | undefined
  onReadBackPaused: (() => void) | undefined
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
    sleep: () => Effect.void,
  }
}

const unsupported = Effect.fail(new SignalAccountRefused({ status: 503, code: "UNREACHABLE", message: "unused" }))

function makeDummyChat(chat: string, meta: ChatMeta | undefined): SignalChat {
  return {
    chat,
    title: chat,
    kind: meta !== undefined && !meta.postable ? "GroupV2" : "DirectChat",
    unread: 0,
    pinned: false,
    muted: false,
    archived: false,
    blocked: false,
    requestState: meta !== undefined && !meta.requestAccepted ? "PendingRequest" : "Accepted",
    safetyState: meta !== undefined && meta.safetyChanged ? "Changed" : "Verified",
    disappearingSeconds: 0,
    isMember: meta?.postable ?? true,
    isAdmin: false,
    adminOnly: false,
  }
}

function createSession(): Session {
  const chats = new Map<string, ChatMeta>()
  const idMap = new Map<number, number>()
  const reverseIdMap = new Map<number, number>()
  const session: Session = {
    agent: undefined as never,
    clock: undefined as never,
    chats,
    idMap,
    reverseIdMap,
    now: 0,
    pendingAutoSpecId: undefined,
    sessionListener: undefined,
    pendingSend: undefined,
    pendingReadBack: undefined,
    onSendPaused: undefined,
    onReadBackPaused: undefined,
  }
  const clock = makeClock(session)
  Object.assign(session, { clock })

  function pauseOp<A>(kind: "change" | "void"): Effect.Effect<A, SignalAccountRefused> {
    return Effect.suspend(() => {
      const current = Effect.runSync(session.agent.state())
      const realId = current.carrying.id
      if (session.pendingAutoSpecId !== undefined && !reverseIdMap.has(realId)) {
        idMap.set(session.pendingAutoSpecId, realId)
        reverseIdMap.set(realId, session.pendingAutoSpecId)
        session.pendingAutoSpecId = undefined
      }
      const specId = reverseIdMap.get(realId) ?? realId
      let resolve!: (value: unknown) => void
      let reject!: (err: SignalAccountRefused) => void
      const wait = new Promise<A>((res, rej) => {
        resolve = (v) => res(v as A)
        reject = (e) => rej(e)
      })
      session.pendingSend = { specId, kind, resolve, reject, done: Promise.resolve() }
      const notify = session.onSendPaused
      session.onSendPaused = undefined
      notify?.()
      return Effect.tryPromise({
        try: () => wait,
        catch: (err) => err instanceof SignalAccountRefused ? err : new SignalAccountRefused({ status: 503, code: "UNREACHABLE", message: "failed" }),
      })
    })
  }

  const account: SignalAccount = {
    configured: true,
    status: () => Effect.succeed({
      configured: true,
      now: session.now,
      auth: {
        stage: "SignedOut", mode: "NoMode", work: "Idle", ticket: 0, credentialRev: 0,
        aciSet: false, deviceId: 0, floodUntil: 0, resendAt: 0, qrExpiresAt: 0,
        pinTriesLeft: 10, transferMethod: "NoTransfer", sasPending: false,
        companionReview: { revision: 0, shown: 0, showing: false }, companionUri: "",
        companionOp: { id: 0, outcome: "Planned" },
        unlinkReview: { revision: 0, shown: 0, showing: false }, unlinkTarget: 0,
        unlinkOp: { id: 0, outcome: "Planned" }, linkedDevices: 0, clock: 0, trouble: "Fine",
      },
    }),
    authState: () => Effect.runSync(account.status()).auth as never,
    noticesState: () => Effect.succeed({
      syncing: false, notifyAllowed: false, since: 0, frontChat: "", frontUntil: 0,
      muted: [], archived: [], blocked: [], upChats: [], posts: 0,
    }),
    signedIn: () => Effect.sync(() => Effect.runSync(session.agent.state()).signedIn),
    frontChat: () => Effect.succeed(""),
    restore: () => Effect.void,
    close: () => Effect.void,
    openOnboarding: () => unsupported,
    choosePrimary: () => unsupported,
    chooseLinked: () => unsupported,
    chooseMigrate: () => unsupported,
    cancelOnboarding: () => unsupported,
    submitPhone: () => unsupported,
    resendCode: () => unsupported,
    registerStart: () => unsupported,
    registerCaptcha: () => unsupported,
    registerVerify: () => unsupported,
    registerProfilePin: () => unsupported,
    beginLinkQr: () => unsupported,
    startLinkQr: () => unsupported,
    confirmLink: () => unsupported,
    startDeviceTransfer: () => unsupported,
    migrateStart: () => unsupported,
    migrateSvrPin: () => unsupported,
    migrateConfirmSas: () => unsupported,
    migrateImportBackup: () => unsupported,
    signOut: () => unsupported,
    updateProfile: () => unsupported,
    privacy: () => unsupported,
    updatePrivacy: () => unsupported,
    updatePin: () => unsupported,
    devices: () => unsupported,
    stageCompanionLink: () => unsupported,
    confirmCompanionLink: () => unsupported,
    dismissCompanionLink: () => unsupported,
    linkCompanion: () => pauseOp<SignalStatus>("void"),
    stageUnlinkDevice: () => unsupported,
    confirmUnlinkDevice: () => unsupported,
    dismissUnlinkDevice: () => unsupported,
    unlinkDevice: () => pauseOp<SignalStatus>("void"),
    chats: () => unsupported,
    chat: (chat) => Effect.succeed(makeDummyChat(chat, chats.get(chat))),
    createChat: () => unsupported,
    pinChat: () => pauseOp<SignalChange>("change"),
    muteChat: () => pauseOp<SignalChange>("change"),
    archiveChat: () => pauseOp<SignalChange>("change"),
    blockChat: () => pauseOp<SignalChange>("change"),
    clearChat: () => pauseOp<SignalChange>("change"),
    deleteChat: () => pauseOp<SignalChange>("change"),
    pinMessage: () => pauseOp<SignalChange>("change"),
    respondRequest: () => pauseOp<SignalChange>("change"),
    setDisappearing: () => pauseOp<SignalChange>("change"),
    history: () => unsupported,
    search: () => unsupported,
    send: () => pauseOp<SignalChange>("change"),
    reply: () => pauseOp<SignalChange>("change"),
    forward: () => pauseOp<SignalChange>("change"),
    react: () => pauseOp<SignalChange>("change"),
    edit: () => pauseOp<SignalChange>("change"),
    remove: () => pauseOp<SignalChange>("change"),
    markRead: () => unsupported,
    sendTyping: () => unsupported,
    uploadAttachment: () => unsupported,
    getAttachment: () => unsupported,
    createGroup: () => pauseOp<SignalChat>("void"),
    updateGroup: () => pauseOp<SignalChat>("void"),
    addGroupMembers: () => pauseOp<SignalChat>("void"),
    removeGroupMember: () => pauseOp<SignalChat>("void"),
    leaveGroup: () => pauseOp<SignalChange>("change"),
    setGroupInviteLink: () => unsupported,
    joinGroupByLink: () => unsupported,
    safetyNumber: () => unsupported,
    verifySafetyNumber: () => pauseOp<SignalSafetyNumber>("void"),
    front: () => Effect.void,
    onSession: (listener) => Effect.sync(() => { session.sessionListener = listener }),
    onInbound: () => Effect.void,
  }

  const agent = Effect.runSync(
    Effect.provideService(
      openSignalAgent(account, () => undefined, { show: () => Promise.resolve(), withdraw: () => Promise.resolve() }, undefined, { autoRelease: false }),
      Clock.Clock,
      clock,
    ),
  )
  Object.assign(session, { agent })
  return session
}

function sessionOf(key: string): Session {
  const existing = sessions.get(key)
  if (existing !== undefined) return existing
  const created = createSession()
  sessions.set(key, created)
  return created
}

function projectState(session: Session): AgentSignal {
  const raw = Effect.runSync(session.agent.state())
  const mapId = (id: number) => id === 0 ? 0 : (session.reverseIdMap.get(id) ?? id)
  return {
    ...raw,
    pending: { ...raw.pending, id: mapId(raw.pending.id) },
    carrying: { ...raw.carrying, id: mapId(raw.carrying.id) },
    attempt: { ...raw.attempt, id: mapId(raw.attempt.id) },
    undoSlot: { ...raw.undoSlot, id: mapId(raw.undoSlot.id) },
  }
}

async function drainSession(session: Session): Promise<void> {
  if (session.pendingSend !== undefined) {
    const pending = session.pendingSend
    session.pendingSend = undefined
    if (pending.kind === "change") pending.resolve({ outcome: "unknown" })
    else pending.reject(new SignalAccountRefused({ status: 503, code: "UNREACHABLE", message: "drain" }))
    await pending.done.catch(() => undefined)
  }
  if (session.pendingReadBack !== undefined) {
    const pending = session.pendingReadBack
    session.pendingReadBack = undefined
    pending.resolve(undefined)
    await pending.done.catch(() => undefined)
  }
}

async function runUntilPaused(
  setNotify: (cb: (() => void) | undefined) => void,
  start: () => Promise<{ readonly _tag: "Success" | "Failure" }>,
  attachDone: (done: Promise<void>) => void,
): Promise<"accepted" | "refused"> {
  const gate = Promise.withResolvers<void>()
  setNotify(gate.resolve)
  const work = start()
  const outcome = await Promise.race([
    gate.promise.then(() => "paused" as const),
    work.then((res) => (res._tag === "Success" ? "done" as const : "refused" as const)),
  ])
  setNotify(undefined)
  if (outcome === "refused") return "refused"
  if (outcome === "paused") attachDone(work.then(() => undefined))
  return "accepted"
}

function runWith<A, E>(session: Session, work: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(Effect.provideService(work, Clock.Clock, session.clock))
}

export const driver: Driver<AgentSignal> = {
  async reset() {
    for (const session of sessions.values()) await drainSession(session)
    sessions.clear()
  },
  async dispatch(key: string, event: Event, by?: unknown) {
    const session = sessionOf(key)
    const actor = by as Actor | undefined
    switch (event.type) {
      case "sessionChanged": {
        if (actor !== "Agent") return "refused"
        const current = Effect.runSync(session.agent.state())
        if (event.signedIn === current.signedIn) return "refused"
        if (session.sessionListener !== undefined) {
          await runWith(session, session.sessionListener(event.signedIn))
        }
        return "accepted"
      }
      case "runRead": {
        if (actor !== "Agent") return "refused"
        return (await runWith(session, session.agent.read(event.tool, event.chat, event.limit, event.query))) ? "accepted" : "refused"
      }
      case "propose": {
        if (actor !== "Agent") return "refused"
        const current = projectState(session)
        if (event.id <= 0 || event.id <= current.pending.id || event.id <= current.carrying.id) return "refused"
        if (event.req.chat !== "") {
          session.chats.set(event.req.chat, {
            postable: event.req.postable,
            safetyChanged: event.req.safetyChanged,
            requestAccepted: event.req.requestAccepted,
          })
        }
        const outcome = await runWith(session, Effect.result(session.agent.propose({
          opKind: event.req.opKind,
          chat: event.req.chat,
          targetMsg: event.req.targetMsg,
          text: event.req.text,
        })))
        if (outcome._tag === "Failure") return "refused"
        const realId = outcome.success.proposal.id
        session.idMap.set(event.id, realId)
        session.reverseIdMap.set(realId, event.id)
        return "accepted"
      }
      case "approve": {
        if (actor !== "Owner") return "refused"
        const realId = session.idMap.get(event.id)
        if (realId === undefined) return "refused"
        return runUntilPaused(
          (cb) => { session.onSendPaused = cb },
          () => runWith(session, Effect.result(session.agent.approve(realId, event.revision))),
          (done) => { if (session.pendingSend !== undefined) session.pendingSend.done = done },
        )
      }
      case "decline": {
        if (actor !== "Owner") return "refused"
        const realId = session.idMap.get(event.id)
        if (realId === undefined) return "refused"
        const outcome = await runWith(session, Effect.result(session.agent.decline(realId)))
        return outcome._tag === "Success" ? "accepted" : "refused"
      }
      case "stagePolicyChange": {
        if (actor !== "Owner") return "refused"
        const outcome = await runWith(session, Effect.result(session.agent.stagePolicyChange({
          mode: event.nextPolicy.mode,
          autoChats: [...event.nextPolicy.autoChats],
          allowAutoReact: event.nextPolicy.allowAutoReact,
          undoWindowMs: event.nextPolicy.undoWindowMs,
        })))
        return outcome._tag === "Success" ? "accepted" : "refused"
      }
      case "confirmPolicyChange": {
        if (actor !== "Owner") return "refused"
        const outcome = await runWith(session, Effect.result(session.agent.confirmPolicyChange()))
        return outcome._tag === "Success" ? "accepted" : "refused"
      }
      case "dismissPolicyChange": {
        if (actor !== "Owner") return "refused"
        const outcome = await runWith(session, Effect.result(session.agent.dismissPolicyChange()))
        return outcome._tag === "Success" ? "accepted" : "refused"
      }
      case "autoSend": {
        if (actor !== "Agent") return "refused"
        const current = projectState(session)
        if (event.id <= 0 || event.id <= current.pending.id || event.id <= current.carrying.id) return "refused"
        session.now = event.now
        if (event.auto.targetChat !== "") {
          session.chats.set(event.auto.targetChat, {
            postable: true,
            safetyChanged: event.auto.safetyChanged,
            requestAccepted: event.auto.requestAccepted,
          })
        }
        if (current.policy.undoWindowMs > 0) {
          const outcome = await runWith(session, Effect.result(session.agent.autoSend({
            opKind: event.auto.opKind,
            sourceChat: event.auto.sourceChat,
            targetChat: event.auto.targetChat,
            targetMsg: event.auto.targetMsg,
            text: event.auto.text,
          })))
          if (outcome._tag === "Failure") return "refused"
          const realId = outcome.success.id
          session.idMap.set(event.id, realId)
          session.reverseIdMap.set(realId, event.id)
          return "accepted"
        }
        session.pendingAutoSpecId = event.id
        const res = await runUntilPaused(
          (cb) => { session.onSendPaused = cb },
          () => runWith(session, Effect.result(session.agent.autoSend({
            opKind: event.auto.opKind,
            sourceChat: event.auto.sourceChat,
            targetChat: event.auto.targetChat,
            targetMsg: event.auto.targetMsg,
            text: event.auto.text,
          }))),
          (done) => { if (session.pendingSend !== undefined) session.pendingSend.done = done },
        )
        session.pendingAutoSpecId = undefined
        return res
      }
      case "undoAutoSend": {
        if (actor !== "Owner") return "refused"
        const realId = session.idMap.get(event.id)
        if (realId === undefined) return "refused"
        session.now = event.now
        const outcome = await runWith(session, Effect.result(session.agent.undoAutoSend(realId)))
        return outcome._tag === "Success" ? "accepted" : "refused"
      }
      case "releaseAutoSend": {
        if (actor !== "Agent") return "refused"
        const realId = session.idMap.get(event.id)
        if (realId === undefined) return "refused"
        session.now = event.now
        return runUntilPaused(
          (cb) => { session.onSendPaused = cb },
          () => runWith(session, Effect.result(session.agent.releaseAutoSend(realId))),
          (done) => { if (session.pendingSend !== undefined) session.pendingSend.done = done },
        )
      }
      case "answered": {
        if (actor !== "Network") return "refused"
        const current = projectState(session)
        if (current.attempt.outcome !== "Sent" || current.attempt.id !== event.id) return "refused"
        const pending = session.pendingSend
        if (pending === undefined || pending.specId !== event.id) return "refused"
        session.pendingSend = undefined
        if (pending.kind === "change") {
          const outcome = !event.known ? "unknown" : event.ok ? "delivered" : "not-delivered"
          pending.resolve({ outcome })
        } else if (event.ok && event.known) {
          pending.resolve({ ok: true })
        } else {
          pending.reject(new SignalAccountRefused({ status: event.known ? 409 : 503, code: event.known ? "REFUSED" : "UNREACHABLE", message: "refused" }))
        }
        await pending.done
        return "accepted"
      }
      case "readBackSend": {
        if (actor !== "Agent") return "refused"
        return runUntilPaused(
          (cb) => { session.onReadBackPaused = cb },
          () => runWith(session, Effect.result(session.agent.readBack(() => Effect.suspend(() => {
            const ticket = Effect.runSync(session.agent.state()).readback.ticket
            const gate = Promise.withResolvers<number | undefined>()
            session.pendingReadBack = { ticket, resolve: gate.resolve, done: Promise.resolve() }
            const notify = session.onReadBackPaused
            session.onReadBackPaused = undefined
            notify?.()
            return Effect.promise(() => gate.promise)
          })))),
          (done) => { if (session.pendingReadBack !== undefined) session.pendingReadBack.done = done },
        )
      }
      case "readBackAnswered": {
        if (actor !== "Network") return "refused"
        const current = Effect.runSync(session.agent.state())
        if (current.readback.status !== "Loading" || current.readback.ticket !== event.ticket) return "refused"
        const pending = session.pendingReadBack
        if (pending === undefined || pending.ticket !== event.ticket) return "refused"
        session.pendingReadBack = undefined
        const message = event.evidence.tag === "ExactSendReceipt" ? event.evidence.message : undefined
        pending.resolve(message)
        await pending.done
        return "accepted"
      }
    }
  },
  observe(key: string) {
    return projectState(sessionOf(key))
  },
}

export const options: Options<AgentSignal> = {
  keys: ["signal-agent-a", "signal-agent-b"],
}
