// spec/signal/chats.md, "Story: Browse, filter, search and manage my Signal chats and message requests"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/signal__chats.conformance.ts"
import type { Actor, ChatList, Event, ListAnswer } from "../../gen/signal__chats.ts"
import { signalChatListScreen, type SignalAccountReply } from "../../src/index.vibe"
import { createScreenSessions } from "../driver-harness.ts"

function replyForListAnswer(answer: ListAnswer): SignalAccountReply | Error {
  if (answer.tag === "ListErr") {
    if (answer.failure === "Offline") return new Error("offline")
    if (answer.failure === "Revoked") {
      return { status: 409, body: { error: { code: "SIGNAL_SIGNED_OUT", message: "revoked" } } }
    }
    return { status: 503, body: { error: { code: "UNREACHABLE", message: "unreachable" } } }
  }
  const pinned = new Set(answer.pinned)
  const muted = new Set(answer.muted)
  const archived = new Set(answer.archived)
  const blocked = new Set(answer.blocked)
  const chatKeys = [...new Set([...answer.seen, ...answer.pinned, ...answer.muted, ...answer.archived, ...answer.blocked])]
  return {
    status: 200,
    body: {
      chats: chatKeys.map((chat) => ({
        chat,
        title: chat,
        kind: chat.startsWith("group:") ? "GroupV2" : chat === "note:self" ? "NoteToSelf" : "DirectChat",
        unread: 0,
        pinned: pinned.has(chat),
        muted: muted.has(chat),
        archived: archived.has(chat),
        blocked: blocked.has(chat),
        requestState: blocked.has(chat) ? "Blocked" : "Accepted",
        safetyState: "Verified",
        disappearingSeconds: 0,
        isMember: true,
        isAdmin: false,
        adminOnly: false,
      })),
      cursor: answer.following,
      found: answer.found,
      unread: answer.unread,
      requests: answer.requests,
      now: answer.now,
    },
  }
}

interface WriteMeta {
  readonly chat: string
  readonly flag: boolean
  readonly isRead: boolean
}

const lastMutateFlags = new Map<string, boolean>()
let activeKey = ""

const harness = createScreenSessions<ChatList, Event, null, WriteMeta>({
  makeScreen: signalChatListScreen,
  readId: (state) => state.list.ticket,
  writeId: (state) => state.mutationOp.id,
  onRequest: (path, body, state, pauseRead, pauseWrite) => {
    if (path.startsWith("/api/signal/account/chats?")) return pauseRead(state.list.ticket, null)
    const req = typeof body === "object" && body !== null ? body as Record<string, unknown> : {}
    const flag = lastMutateFlags.get(activeKey) ?? true
    if (path === "/api/signal/account/read") {
      return pauseWrite(state.mutationOp.id, { chat: typeof req.chat === "string" ? req.chat : "", flag, isRead: true })
    }
    if (path.endsWith("/pin") || path.endsWith("/mute") || path.endsWith("/archive") || path.endsWith("/request")) {
      const parts = path.split("/")
      const chat = decodeURIComponent(parts[parts.length - 2] ?? "")
      return pauseWrite(state.mutationOp.id, { chat, flag, isRead: false })
    }
    return Effect.succeed({ status: 200, body: { outcome: "delivered" } })
  },
})

function actorAllowed(event: Event, by: Actor | undefined): boolean {
  switch (event.type) {
    case "sessionChanged":
    case "listed":
    case "mutationAnswered":
      return by === "Service"
    case "chooseFilter":
    case "search":
    case "refresh":
    case "loadMore":
      return by === "Owner" || by === "Agent"
    case "mutateChat":
      return event.kind === "DeleteRequest" || event.kind === "BlockSender"
        ? by === "Owner"
        : (by === "Owner" || by === "Agent")
  }
}

export const driver: Driver<ChatList> = {
  reset: harness.reset,
  observe: harness.observe,
  async dispatch(key: string, event: Event, by?: unknown) {
    if (!actorAllowed(event, by as Actor | undefined)) return "refused"
    const session = harness.sessionOf(key)
    switch (event.type) {
      case "sessionChanged":
        if (!event.signedIn) {
          return (await Effect.runPromise(session.screen.send(event))) ? "accepted" : "refused"
        }
        return harness.startRequest(session, event, "read")
      case "chooseFilter":
      case "search":
      case "refresh":
      case "loadMore":
        return harness.startRequest(session, event, "read")
      case "listed":
        return harness.resolvePending(session, session.reads, event.ticket, event, () => replyForListAnswer(event.answer))
      case "mutateChat":
        activeKey = key
        lastMutateFlags.set(key, event.flag)
        return harness.startRequest(session, event, "write")
      case "mutationAnswered": {
        if (!Effect.runSync(session.screen.can(event))) return "refused"
        const pending = session.writes.get(event.id)
        if (pending !== undefined && pending.meta.chat === event.chat && pending.meta.flag === event.flag) {
          session.writes.delete(event.id)
          if (pending.meta.isRead) {
            if (!event.known) pending.resolve(new Error("unknown"))
            else if (!event.ok) pending.resolve({ status: 409, body: { error: { code: "REFUSED", message: "refused" } } })
            else pending.resolve({ status: 200, body: { chat: event.chat, unread: 0, readUpTo: 1 } })
          } else {
            const outcome = !event.known ? "unknown" : event.ok ? "delivered" : "not-delivered"
            pending.resolve({ status: 200, body: { outcome } })
          }
          await pending.done
          return "accepted"
        }
        return (await Effect.runPromise(session.screen.send(event))) ? "accepted" : "refused"
      }
    }
  },
}

export const options: Options<ChatList> = {
  keys: ["signal-chats-a", "signal-chats-b"],
}
