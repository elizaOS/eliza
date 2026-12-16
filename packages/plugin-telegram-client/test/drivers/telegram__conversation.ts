// spec/telegram/conversation.md, "Story: Read and write a Telegram conversation"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/telegram__conversation.conformance.ts"
import type { Conversation, Event } from "../../gen/telegram__conversation.ts"
import { conversationScreen } from "../../src/index.vibe"
import { createScreenSessions } from "../driver-harness.ts"

const harness = createScreenSessions<Conversation, Event, { readonly chat: string }, null>({
  makeScreen: conversationScreen,
  readId: (state) => state.read.ticket,
  writeId: (state) => state.op.id,
  onRequest: (path, body, state, pauseRead, pauseWrite) => {
    if (path.includes("/front")) {
      const req = typeof body === "object" && body !== null ? body as { readonly chat?: string } : {}
      return Effect.succeed({ status: 200, body: { chat: req.chat ?? "" } })
    }
    if (path.includes("/read")) {
      const req = typeof body === "object" && body !== null ? body as { readonly chat?: string; readonly upTo?: number } : {}
      return Effect.succeed({ status: 200, body: { chat: req.chat ?? "user:1", unread: 0, readUpTo: req.upTo ?? 1 } })
    }
    if (path.includes("/history")) return pauseRead(state.read.ticket, { chat: state.chat })
    if (path.includes("/send") || path.includes("/edit") || path.includes("/delete") || path.includes("/react")) {
      return pauseWrite(state.op.id, null)
    }
    return Effect.succeed({ status: 200, body: {} })
  },
})

export const driver: Driver<Conversation> = {
  reset: harness.reset,
  observe: harness.observe,
  async dispatch(key: string, event: Event) {
    const session = harness.sessionOf(key)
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
        return harness.startRequest(session, event, "read")
      case "pageRead":
        return harness.resolvePending(session, session.reads, event.ticket, event, (pending) => {
          if (!event.ok) return new Error("read failed")
          const messages = event.upTo > 0
            ? [{ id: event.upTo, chat: pending.meta.chat, date: 1, text: "hi", out: false, mentioned: false, reactions: [] }]
            : []
          return { status: 200, body: { messages, cursor: event.following, unread: event.unread, readUpTo: 0 } }
        })
      case "send":
      case "edit":
      case "confirmDelete":
      case "react":
        return harness.startRequest(session, event, "write")
      case "changeAnswered":
        return harness.resolvePending(session, session.writes, event.id, event, () => ({
          status: 200,
          body: { outcome: !event.known ? "unknown" : event.ok ? "delivered" : "not-delivered" },
        }))
    }
  },
}

export const options: Options<Conversation> = {
  keys: ["conv-a", "conv-b"],
}
