// spec/telegram/chats.md, "Story: Browse and search my Telegram chats"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/telegram__chats.conformance.ts"
import type { ChatList, Event, ListAnswer } from "../../gen/telegram__chats.ts"
import {
  chatListScreen, telegramAccountClient, TelegramAccountUnreachable,
  type ChatListScreen, type TelegramAccountReply,
} from "../../src/index.vibe"

interface PendingRead {
  readonly ticket: number
  readonly resolve: (reply: TelegramAccountReply | Error) => void
  done: Promise<boolean>
}

interface PendingMute {
  readonly id: number
  readonly chat: string
  readonly muted: boolean
  readonly resolve: (reply: TelegramAccountReply | Error) => void
  done: Promise<boolean>
}

interface Session {
  readonly screen: ChatListScreen
  readonly pendingReads: Map<number, PendingRead>
  readonly pendingMutes: Map<number, PendingMute>
  onRequest: (() => void) | undefined
}

const sessions = new Map<string, Session>()

function replyForListAnswer(answer: ListAnswer): TelegramAccountReply | Error {
  if (answer.tag === "ListErr") {
    if (answer.failure === "Offline") return new Error("offline")
    if (answer.failure === "Revoked") {
      return { status: 409, body: { error: { code: "TELEGRAM_SIGNED_OUT", message: "revoked" } } }
    }
    return { status: 503, body: { error: { code: "UNREACHABLE", message: "unreachable" } } }
  }
  return {
    status: 200,
    body: {
      chats: [],
      folders: [],
      cursor: answer.following,
      found: answer.found,
      unread: answer.unread,
      mentions: answer.mentions,
      now: answer.now,
    },
  }
}

function createSession(): Session {
  const pendingReads = new Map<number, PendingRead>()
  const pendingMutes = new Map<number, PendingMute>()
  const holder: { screen?: ChatListScreen } = {}
  const session: Session = {
    get screen() { return holder.screen! },
    pendingReads,
    pendingMutes,
    onRequest: undefined,
  }
  const client = telegramAccountClient({
    request: (_method, path, body) => Effect.suspend(() => {
      const current = Effect.runSync(holder.screen!.view()).state
      if (path.includes("/chats")) {
        const ticket = current.list.ticket
        let resolve!: (reply: TelegramAccountReply | Error) => void
        const wait = new Promise<TelegramAccountReply | Error>((res) => { resolve = res })
        pendingReads.set(ticket, { ticket, resolve, done: Promise.resolve(true) })
        const notify = session.onRequest
        session.onRequest = undefined
        notify?.()
        return Effect.promise(() => wait).pipe(
          Effect.flatMap((reply) => reply instanceof Error
            ? Effect.fail(new TelegramAccountUnreachable({ reason: reply.message }))
            : Effect.succeed(reply)),
        )
      }
      if (path.includes("/mute")) {
        const id = current.muteOp.id
        const req = typeof body === "object" && body !== null ? body as { readonly chat?: string; readonly muted?: boolean } : {}
        let resolve!: (reply: TelegramAccountReply | Error) => void
        const wait = new Promise<TelegramAccountReply | Error>((res) => { resolve = res })
        pendingMutes.set(id, { id, chat: req.chat ?? "", muted: req.muted === true, resolve, done: Promise.resolve(true) })
        const notify = session.onRequest
        session.onRequest = undefined
        notify?.()
        return Effect.promise(() => wait).pipe(
          Effect.flatMap((reply) => reply instanceof Error
            ? Effect.fail(new TelegramAccountUnreachable({ reason: reply.message }))
            : Effect.succeed(reply)),
        )
      }
      return Effect.succeed({ status: 200, body: {} })
    }),
  })
  holder.screen = Effect.runSync(chatListScreen(client))
  return session
}

function sessionOf(key: string): Session {
  const existing = sessions.get(key)
  if (existing !== undefined) return existing
  const created = createSession()
  sessions.set(key, created)
  return created
}

async function drainSession(session: Session): Promise<void> {
  for (const read of session.pendingReads.values()) read.resolve(new Error("reset"))
  for (const mute of session.pendingMutes.values()) mute.resolve(new Error("reset"))
  const waits = [
    ...[...session.pendingReads.values()].map((r) => r.done),
    ...[...session.pendingMutes.values()].map((m) => m.done),
  ]
  session.pendingReads.clear()
  session.pendingMutes.clear()
  await Promise.allSettled(waits)
}

async function startWithRequest(session: Session, event: Event, kind: "read" | "mute"): Promise<"accepted" | "refused"> {
  let notifyPaused!: () => void
  const paused = new Promise<void>((res) => { notifyPaused = res })
  session.onRequest = notifyPaused
  const work = Effect.runPromise(session.screen.send(event))
  const outcome = await Promise.race([
    paused.then(() => "paused" as const),
    work.then((ok) => ok ? "done" as const : "refused" as const),
  ])
  session.onRequest = undefined
  if (outcome === "refused") return "refused"
  if (outcome === "paused") {
    const state = Effect.runSync(session.screen.view()).state
    if (kind === "read") {
      const entry = session.pendingReads.get(state.list.ticket)
      if (entry !== undefined) entry.done = work
    } else {
      const entry = session.pendingMutes.get(state.muteOp.id)
      if (entry !== undefined) entry.done = work
    }
  }
  return "accepted"
}

export const driver: Driver<ChatList> = {
  async reset() {
    for (const session of sessions.values()) await drainSession(session)
    sessions.clear()
  },
  async dispatch(key: string, event: Event) {
    const session = sessionOf(key)
    switch (event.type) {
      case "sessionChanged":
        if (!event.signedIn) {
          return (await Effect.runPromise(session.screen.send(event))) ? "accepted" : "refused"
        }
        return startWithRequest(session, event, "read")
      case "chooseFilter":
      case "search":
      case "refresh":
      case "loadMore":
        return startWithRequest(session, event, "read")
      case "listed": {
        if (!Effect.runSync(session.screen.can(event))) return "refused"
        const pending = session.pendingReads.get(event.ticket)
        if (pending === undefined) return "refused"
        session.pendingReads.delete(event.ticket)
        pending.resolve(replyForListAnswer(event.answer))
        await pending.done
        return "accepted"
      }
      case "toggleMute":
        return startWithRequest(session, event, "mute")
      case "muteAnswered": {
        if (!Effect.runSync(session.screen.can(event))) return "refused"
        const pending = session.pendingMutes.get(event.id)
        if (pending !== undefined && pending.chat === event.chat && pending.muted === event.muted) {
          session.pendingMutes.delete(event.id)
          const outcome = !event.known ? "unknown" : event.ok ? "delivered" : "not-delivered"
          pending.resolve({ status: 200, body: { outcome, chat: event.chat, muteUntil: event.muted ? 2147483647 : 0 } })
          await pending.done
          return "accepted"
        }
        return (await Effect.runPromise(session.screen.send(event))) ? "accepted" : "refused"
      }
    }
  },
  observe(key: string) {
    return Effect.runSync(sessionOf(key).screen.view()).state
  },
}

export const options: Options<ChatList> = {
  keys: ["list-a", "list-b"],
}
