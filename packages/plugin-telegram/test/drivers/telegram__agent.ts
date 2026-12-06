// spec/telegram/agent.md, "Story: Let the agent read and send my Telegram messages only as I allow"
import { Clock, Effect } from "effect"
import type { Change, TelegramChat } from "@elizaos/plugin-telegram-client"
import type { Driver, Options } from "../../gen/telegram__agent.conformance.ts"
import type { Actor, AgentTelegram, Event } from "../../gen/telegram__agent.ts"
import { openTelegramAgent, type TelegramAgent } from "../../src/account/agent.vibe"
import { TelegramAccountRefused, type TelegramAccount } from "../../src/account/service.vibe"

interface PendingSend {
  readonly specId: number
  readonly resolve: (change: Change) => void
  done: Promise<void>
}

interface PendingReadBack {
  readonly ticket: number
  readonly resolve: (message: number | undefined) => void
  done: Promise<void>
}

interface Session {
  readonly agent: TelegramAgent
  readonly clock: Clock.Clock
  readonly postable: Map<string, boolean>
  readonly idMap: Map<number, number>
  readonly reverseIdMap: Map<number, number>
  sessionListener: ((signedIn: boolean) => Effect.Effect<void>) | undefined
  pendingSend: PendingSend | undefined
  pendingReadBack: PendingReadBack | undefined
  onSendPaused: (() => void) | undefined
  onReadBackPaused: (() => void) | undefined
}

const sessions = new Map<string, Session>()

function makeZeroClock(): Clock.Clock {
  return {
    currentTimeMillisUnsafe: () => 0,
    currentTimeMillis: Effect.succeed(0),
    currentTimeNanosUnsafe: () => 0n,
    currentTimeNanos: Effect.succeed(0n),
    monotonicTimeNanosUnsafe: () => 0n,
    monotonicTimeNanos: Effect.succeed(0n),
    sleep: () => Effect.void,
  }
}

const unsupported = Effect.fail(new TelegramAccountRefused({ status: 503, code: "UNREACHABLE", message: "unused" }))

function createSession(): Session {
  const clock = makeZeroClock()
  const postable = new Map<string, boolean>()
  const idMap = new Map<number, number>()
  const reverseIdMap = new Map<number, number>()
  const session: Session = {
    agent: undefined as never,
    clock,
    postable,
    idMap,
    reverseIdMap,
    sessionListener: undefined,
    pendingSend: undefined,
    pendingReadBack: undefined,
    onSendPaused: undefined,
    onReadBackPaused: undefined,
  }
  const account: TelegramAccount = {
    configured: true,
    status: () => Effect.succeed({
      configured: true,
      now: 0,
      auth: { stage: "SignedOut", work: "Idle", ticket: 0, account: 0, credentialRev: 0, floodUntil: 0, resendAt: 0, qrExpiresAt: 0, clock: 0, trouble: "Fine" },
    }),
    signedIn: () => Effect.sync(() => Effect.runSync(session.agent.state()).signedIn),
    openSignIn: () => unsupported,
    signIn: () => unsupported,
    signOut: () => unsupported,
    restore: () => Effect.void,
    close: () => Effect.void,
    chats: () => unsupported,
    chat: (chat) => Effect.succeed<TelegramChat | undefined>({
      chat,
      title: chat,
      kind: "DirectMessage",
      unread: 0,
      mentions: 0,
      pinned: false,
      archived: false,
      muteUntil: 0,
      canPost: postable.get(chat) ?? true,
      readInboxMaxId: 0,
    }),
    chatPhoto: () => unsupported,
    messageMedia: () => unsupported,
    history: () => unsupported,
    dayHistory: () => unsupported,
    search: () => unsupported,
    send: (_chat, _text, _key, _replyTo) => Effect.suspend(() => {
      const current = Effect.runSync(session.agent.state())
      const specId = reverseIdMap.get(current.carrying.id) ?? current.carrying.id
      let resolve!: (change: Change) => void
      const wait = new Promise<Change>((res) => { resolve = res })
      session.pendingSend = { specId, resolve, done: Promise.resolve() }
      const notify = session.onSendPaused
      session.onSendPaused = undefined
      notify?.()
      return Effect.promise(() => wait)
    }),
    sendMedia: () => unsupported,
    edit: () => unsupported,
    remove: () => unsupported,
    react: () => unsupported,
    forward: () => unsupported,
    pin: () => unsupported,
    botCallback: () => unsupported,
    botCommands: () => unsupported,
    requestWebApp: () => unsupported,
    markRead: () => unsupported,
    mute: () => unsupported,
    profile: () => unsupported,
    updateMeProfile: () => unsupported,
    resolve: () => unsupported,
    contacts: () => unsupported,
    front: () => Effect.void,
    onSession: (listener) => Effect.sync(() => { session.sessionListener = listener }),
  }
  const agent = Effect.runSync(
    Effect.provideService(
      openTelegramAgent(account, () => undefined, { show: () => Promise.resolve(), withdraw: () => Promise.resolve() }),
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

function projectState(session: Session): AgentTelegram {
  const raw = Effect.runSync(session.agent.state())
  const mapId = (id: number) => id === 0 ? 0 : (session.reverseIdMap.get(id) ?? id)
  return {
    ...raw,
    pending: { ...raw.pending, id: mapId(raw.pending.id) },
    carrying: { ...raw.carrying, id: mapId(raw.carrying.id) },
    attempt: { ...raw.attempt, id: mapId(raw.attempt.id) },
  }
}

async function drainSession(session: Session): Promise<void> {
  if (session.pendingSend !== undefined) {
    const pending = session.pendingSend
    session.pendingSend = undefined
    pending.resolve({ outcome: "unknown" })
    await pending.done.catch(() => undefined)
  }
  if (session.pendingReadBack !== undefined) {
    const pending = session.pendingReadBack
    session.pendingReadBack = undefined
    pending.resolve(undefined)
    await pending.done.catch(() => undefined)
  }
}

export const driver: Driver<AgentTelegram> = {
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
          await Effect.runPromise(session.sessionListener(event.signedIn))
        }
        return "accepted"
      }
      case "runRead": {
        if (actor !== "Agent") return "refused"
        return (await Effect.runPromise(session.agent.read(event.tool, event.chat, event.limit, event.query))) ? "accepted" : "refused"
      }
      case "propose": {
        if (actor !== "Agent") return "refused"
        const current = projectState(session)
        if (event.id <= 0 || event.id <= current.pending.id || event.id <= current.carrying.id) return "refused"
        session.postable.set(event.chat, event.postable)
        const outcome = await Effect.runPromise(Effect.result(session.agent.propose(event.chat, event.text)))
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
        let notifyPaused!: () => void
        const paused = new Promise<void>((res) => { notifyPaused = res })
        session.onSendPaused = notifyPaused
        const work = Effect.runPromise(Effect.result(session.agent.approve(realId, event.revision)))
        const outcome = await Promise.race([
          paused.then(() => "paused" as const),
          work.then((res) => res._tag === "Success" ? "done" as const : "refused" as const),
        ])
        session.onSendPaused = undefined
        if (outcome === "refused") return "refused"
        if (outcome === "paused" && session.pendingSend !== undefined) {
          session.pendingSend.done = work.then(() => undefined)
        }
        return "accepted"
      }
      case "decline": {
        if (actor !== "Owner") return "refused"
        const realId = session.idMap.get(event.id)
        if (realId === undefined) return "refused"
        const outcome = await Effect.runPromise(Effect.result(session.agent.decline(realId)))
        return outcome._tag === "Success" ? "accepted" : "refused"
      }
      case "answered": {
        if (actor !== "Network") return "refused"
        const current = projectState(session)
        if (current.attempt.outcome !== "Sent" || current.attempt.id !== event.id) return "refused"
        const pending = session.pendingSend
        if (pending === undefined || pending.specId !== event.id) return "refused"
        session.pendingSend = undefined
        const outcome = !event.known ? "unknown" : event.ok ? "delivered" : "not-delivered"
        pending.resolve({ outcome })
        await pending.done
        return "accepted"
      }
      case "readBackSend": {
        if (actor !== "Agent") return "refused"
        let notifyPaused!: () => void
        const paused = new Promise<void>((res) => { notifyPaused = res })
        session.onReadBackPaused = notifyPaused
        const work = Effect.runPromise(Effect.result(session.agent.readBack(() => Effect.suspend(() => {
          const ticket = Effect.runSync(session.agent.state()).readback.ticket
          let resolve!: (message: number | undefined) => void
          const wait = new Promise<number | undefined>((res) => { resolve = res })
          session.pendingReadBack = { ticket, resolve, done: Promise.resolve() }
          const notify = session.onReadBackPaused
          session.onReadBackPaused = undefined
          notify?.()
          return Effect.promise(() => wait)
        }))))
        const outcome = await Promise.race([
          paused.then(() => "paused" as const),
          work.then((res) => res._tag === "Success" ? "done" as const : "refused" as const),
        ])
        session.onReadBackPaused = undefined
        if (outcome === "refused") return "refused"
        if (outcome === "paused" && session.pendingReadBack !== undefined) {
          session.pendingReadBack.done = work.then(() => undefined)
        }
        return "accepted"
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

export const options: Options<AgentTelegram> = {
  keys: ["agent-a", "agent-b"],
}
