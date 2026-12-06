// spec/telegram/conversation.md, "Story: Read and write a Telegram conversation"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/telegram__conversation.conformance.ts"
import type { Conversation, Event } from "../../gen/telegram__conversation.ts"
import {
  conversationScreen, telegramAccountClient, TelegramAccountUnreachable,
  type ConversationScreen, type TelegramAccountReply,
} from "../../src/index.vibe"

interface PendingRead {
  readonly ticket: number
  readonly chat: string
  readonly resolve: (reply: TelegramAccountReply | Error) => void
  done: Promise<boolean>
}

interface PendingChange {
  readonly id: number
  readonly resolve: (reply: TelegramAccountReply | Error) => void
  done: Promise<boolean>
}

interface Session {
  readonly screen: ConversationScreen
  readonly pendingReads: Map<number, PendingRead>
  readonly pendingChanges: Map<number, PendingChange>
  onRequest: (() => void) | undefined
}

const sessions = new Map<string, Session>()

function createSession(): Session {
  const pendingReads = new Map<number, PendingRead>()
  const pendingChanges = new Map<number, PendingChange>()
  const holder: { screen?: ConversationScreen } = {}
  const session: Session = {
    get screen() { return holder.screen! },
    pendingReads,
    pendingChanges,
    onRequest: undefined,
  }
  const client = telegramAccountClient({
    request: (_method, path, body) => Effect.suspend(() => {
      const current = Effect.runSync(holder.screen!.view()).state
      if (path.includes("/front")) {
        const req = typeof body === "object" && body !== null ? body as { readonly chat?: string } : {}
        return Effect.succeed({ status: 200, body: { chat: req.chat ?? "" } })
      }
      if (path.includes("/read")) {
        const req = typeof body === "object" && body !== null ? body as { readonly chat?: string; readonly upTo?: number } : {}
        return Effect.succeed({ status: 200, body: { chat: req.chat ?? "user:1", unread: 0, readUpTo: req.upTo ?? 1 } })
      }
      if (path.includes("/history")) {
        const ticket = current.read.ticket
        let resolve!: (reply: TelegramAccountReply | Error) => void
        const wait = new Promise<TelegramAccountReply | Error>((res) => { resolve = res })
        pendingReads.set(ticket, { ticket, chat: current.chat, resolve, done: Promise.resolve(true) })
        const notify = session.onRequest
        session.onRequest = undefined
        notify?.()
        return Effect.promise(() => wait).pipe(
          Effect.flatMap((reply) => reply instanceof Error
            ? Effect.fail(new TelegramAccountUnreachable({ reason: reply.message }))
            : Effect.succeed(reply)),
        )
      }
      if (path.includes("/send") || path.includes("/edit") || path.includes("/delete") || path.includes("/react")) {
        const id = current.op.id
        let resolve!: (reply: TelegramAccountReply | Error) => void
        const wait = new Promise<TelegramAccountReply | Error>((res) => { resolve = res })
        pendingChanges.set(id, { id, resolve, done: Promise.resolve(true) })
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
  holder.screen = Effect.runSync(conversationScreen(client))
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
  for (const change of session.pendingChanges.values()) change.resolve(new Error("reset"))
  const waits = [
    ...[...session.pendingReads.values()].map((r) => r.done),
    ...[...session.pendingChanges.values()].map((c) => c.done),
  ]
  session.pendingReads.clear()
  session.pendingChanges.clear()
  await Promise.allSettled(waits)
}

async function startWithRequest(session: Session, event: Event, kind: "read" | "change"): Promise<"accepted" | "refused"> {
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
      const entry = session.pendingReads.get(state.read.ticket)
      if (entry !== undefined) entry.done = work
    } else {
      const entry = session.pendingChanges.get(state.op.id)
      if (entry !== undefined) entry.done = work
    }
  }
  return "accepted"
}

export const driver: Driver<Conversation> = {
  async reset() {
    for (const session of sessions.values()) await drainSession(session)
    sessions.clear()
  },
  async dispatch(key: string, event: Event) {
    const session = sessionOf(key)
    switch (event.type) {
      case "sessionChanged":
      case "closeChat":
      case "visibilityChanged":
      case "setReply":
      case "clearReply":
      case "askDelete":
      case "dismissDelete":
        return (await Effect.runPromise(session.screen.send(event))) ? "accepted" : "refused"
      case "openChat":
      case "loadOlder":
        return startWithRequest(session, event, "read")
      case "pageRead": {
        if (!Effect.runSync(session.screen.can(event))) return "refused"
        const pending = session.pendingReads.get(event.ticket)
        if (pending === undefined) return "refused"
        session.pendingReads.delete(event.ticket)
        if (!event.ok) {
          pending.resolve(new Error("read failed"))
        } else {
          const messages = event.upTo > 0
            ? [{ id: event.upTo, chat: pending.chat, date: 1, text: "hi", out: false, mentioned: false, reactions: [] }]
            : []
          pending.resolve({ status: 200, body: { messages, cursor: event.following, unread: event.unread, readUpTo: 0 } })
        }
        await pending.done
        return "accepted"
      }
      case "send":
      case "edit":
      case "confirmDelete":
      case "react":
        return startWithRequest(session, event, "change")
      case "changeAnswered": {
        if (!Effect.runSync(session.screen.can(event))) return "refused"
        const pending = session.pendingChanges.get(event.id)
        if (pending === undefined) return "refused"
        session.pendingChanges.delete(event.id)
        const outcome = !event.known ? "unknown" : event.ok ? "delivered" : "not-delivered"
        pending.resolve({ status: 200, body: { outcome } })
        await pending.done
        return "accepted"
      }
    }
  },
  observe(key: string) {
    return Effect.runSync(sessionOf(key).screen.view()).state
  },
}

export const options: Options<Conversation> = {
  keys: ["conv-a", "conv-b"],
}
