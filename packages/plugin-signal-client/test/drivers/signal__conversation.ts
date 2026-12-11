// spec/signal/conversation.md, "Story: Read and write a Signal conversation safely"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/signal__conversation.conformance.ts"
import type { Actor, Conversation, Event } from "../../gen/signal__conversation.ts"
import { signalConversationScreen, type SignalAccountReply } from "../../src/index.vibe"
import { createScreenSessions } from "../driver-harness.ts"

interface WriteMeta {
  readonly kind: "change" | "chat" | "safety"
  readonly chat: string
}

const harness = createScreenSessions<Conversation, Event, { readonly chat: string }, WriteMeta>({
  makeScreen: signalConversationScreen,
  readId: (state) => state.read.ticket,
  writeId: (state) => state.op.id,
  onRequest: (path, body, state, pauseRead, pauseWrite) => {
    if (path === "/api/signal/account/front") {
      const req = typeof body === "object" && body !== null ? body as { readonly chat?: string } : {}
      return Effect.succeed({ status: 200, body: { chat: req.chat ?? "" } })
    }
    if (path === "/api/signal/account/read") {
      const req = typeof body === "object" && body !== null ? body as { readonly chat?: string; readonly upTo?: number } : {}
      return Effect.succeed({ status: 200, body: { chat: req.chat ?? "aci:alice", unread: 0, readUpTo: req.upTo ?? 1 } })
    }
    if (path.startsWith("/api/signal/account/history?")) {
      return pauseRead(state.read.ticket, { chat: state.chat })
    }
    if (path.endsWith("/verify")) {
      return pauseWrite(state.op.id, { kind: "safety", chat: state.chat })
    }
    if (path.startsWith("/api/signal/account/groups/") && !path.endsWith("/leave")) {
      return pauseWrite(state.op.id, { kind: "chat", chat: state.chat })
    }
    return pauseWrite(state.op.id, { kind: "change", chat: state.chat })
  },
})

function actorAllowed(event: Event, by: Actor | undefined): boolean {
  switch (event.type) {
    case "sessionChanged":
    case "pageRead":
    case "safetyNumberChanged":
    case "changeAnswered":
      return by === "Service"
    case "visibilityChanged":
    case "verifySafetyNumber":
    case "deleteForMe":
    case "askDeleteForEveryone":
    case "confirmDeleteForEveryone":
    case "dismissDeleteForEveryone":
      return by === "Owner"
    case "mutateGroup":
      return event.op === "LeaveGroup" ? by === "Owner" : (by === "Owner" || by === "Agent")
    case "openChat":
    case "closeChat":
    case "loadOlder":
    case "setReply":
    case "clearReply":
    case "send":
    case "react":
    case "edit":
    case "setTimer":
      return by === "Owner" || by === "Agent"
  }
}

function writeReply(meta: WriteMeta, ok: boolean, known: boolean): SignalAccountReply | Error {
  if (meta.kind === "change") {
    return { status: 200, body: { outcome: !known ? "unknown" : ok ? "delivered" : "not-delivered" } }
  }
  if (!known) return new Error("unknown")
  if (!ok) return { status: 409, body: { error: { code: "REFUSED", message: "refused" } } }
  if (meta.kind === "safety") {
    return { status: 200, body: { chat: meta.chat, digits60: "0".repeat(60), fingerprint: "fp-drv", state: "Verified" } }
  }
  return {
    status: 200,
    body: {
      chat: meta.chat,
      title: meta.chat,
      kind: "GroupV2",
      unread: 0,
      pinned: false,
      muted: false,
      archived: false,
      blocked: false,
      requestState: "Accepted",
      safetyState: "Verified",
      disappearingSeconds: 0,
      isMember: true,
      isAdmin: true,
      adminOnly: false,
    },
  }
}

export const driver: Driver<Conversation> = {
  reset: harness.reset,
  observe: harness.observe,
  async dispatch(key: string, event: Event, by?: unknown) {
    if (!actorAllowed(event, by as Actor | undefined)) return "refused"
    const session = harness.sessionOf(key)
    switch (event.type) {
      case "sessionChanged":
      case "closeChat":
      case "visibilityChanged":
      case "safetyNumberChanged":
      case "setReply":
      case "clearReply":
      case "askDeleteForEveryone":
      case "dismissDeleteForEveryone":
        return (await Effect.runPromise(session.screen.send(event))) ? "accepted" : "refused"
      case "openChat":
      case "loadOlder":
        return harness.startRequest(session, event, "read")
      case "pageRead":
        return harness.resolvePending(session, session.reads, event.ticket, event, (pending) => {
          if (!event.ok) return new Error("read failed")
          const messages = event.upTo > 0
            ? [{ id: event.upTo, chat: pending.meta.chat, senderId: pending.meta.chat, timestamp: 1, text: "hi", out: false, reactions: [] }]
            : []
          return { status: 200, body: { messages, cursor: event.following, unread: event.unread, readUpTo: 0 } }
        })
      case "verifySafetyNumber":
      case "send":
      case "react":
      case "edit":
      case "deleteForMe":
      case "confirmDeleteForEveryone":
      case "setTimer":
      case "mutateGroup":
        return harness.startRequest(session, event, "write")
      case "changeAnswered":
        return harness.resolvePending(session, session.writes, event.id, event, (pending) => writeReply(pending.meta, event.ok, event.known))
    }
  },
}

export const options: Options<Conversation> = {
  keys: ["signal-conv-a", "signal-conv-b"],
}
