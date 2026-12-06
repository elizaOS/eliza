// spec/telegram/chats.md, "Story: Browse and search my Telegram chats"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/telegram__chats.conformance.ts"
import type { ChatList, Event, ListAnswer } from "../../gen/telegram__chats.ts"
import { chatListScreen, type TelegramAccountReply } from "../../src/index.vibe"
import { createScreenSessions } from "../driver-harness.ts"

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

const harness = createScreenSessions<ChatList, Event, null, { readonly chat: string; readonly muted: boolean }>({
  makeScreen: chatListScreen,
  readId: (state) => state.list.ticket,
  writeId: (state) => state.muteOp.id,
  onRequest: (path, body, state, pauseRead, pauseWrite) => {
    if (path.includes("/chats")) return pauseRead(state.list.ticket, null)
    if (path.includes("/mute")) {
      const req = typeof body === "object" && body !== null ? body as { readonly chat?: string; readonly muted?: boolean } : {}
      return pauseWrite(state.muteOp.id, { chat: req.chat ?? "", muted: req.muted === true })
    }
    return Effect.succeed({ status: 200, body: {} })
  },
})

export const driver: Driver<ChatList> = {
  reset: harness.reset,
  observe: harness.observe,
  async dispatch(key: string, event: Event) {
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
      case "toggleMute":
        return harness.startRequest(session, event, "write")
      case "muteAnswered": {
        if (!Effect.runSync(session.screen.can(event))) return "refused"
        const pending = session.writes.get(event.id)
        if (pending !== undefined && pending.meta.chat === event.chat && pending.meta.muted === event.muted) {
          session.writes.delete(event.id)
          const outcome = !event.known ? "unknown" : event.ok ? "delivered" : "not-delivered"
          pending.resolve({ status: 200, body: { outcome, chat: event.chat, muteUntil: event.muted ? 2147483647 : 0 } })
          await pending.done
          return "accepted"
        }
        return (await Effect.runPromise(session.screen.send(event))) ? "accepted" : "refused"
      }
    }
  },
}

export const options: Options<ChatList> = {
  keys: ["chats-a", "chats-b"],
}
