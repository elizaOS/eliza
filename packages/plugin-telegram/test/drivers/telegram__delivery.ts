// spec/telegram/delivery.md, "Story: Keep a pinned task board or progress status as one message across edits, deletions, and restarts"
import type { Driver } from "../../gen/telegram__delivery.conformance.ts"
import type { Event, TelegramSlotKind, TelegramSlotState } from "../../gen/telegram__delivery.ts"
import {
  createInMemoryBoardStore,
  createTelegramCompactProgressCallback,
  TelegramTaskBoardManager,
  type BoardMessageStore,
  type TelegramBoardTransport,
} from "../../src/index.vibe"

interface HarnessMessage {
  text: string
  deleted: boolean
  pinned: boolean
}

interface SlotHarness {
  kind: TelegramSlotKind
  readonly store: BoardMessageStore
  readonly transport: TelegramBoardTransport
  readonly messages: Map<number, HarnessMessage>
  board: TelegramTaskBoardManager
  progress: (statusText: string) => Promise<{ readonly messageId: number; readonly action: "posted" | "edited" | "unchanged" }>
  storedId: number
  shownText: number
  posts: number
  edits: number
  unchangedEdits: number
  deletes: number
}

const harnesses = new Map<string, SlotHarness>()

function harnessFor(key: string): SlotHarness {
  const existing = harnesses.get(key)
  if (existing !== undefined) return existing
  const store = createInMemoryBoardStore()
  const messages = new Map<number, HarnessMessage>()
  const counters = {
    storedId: 0,
    shownText: 0,
    posts: 0,
    edits: 0,
    unchangedEdits: 0,
    deletes: 0,
  }
  const transport: TelegramBoardTransport = {
    post: (_chatId, text) => {
      counters.posts += 1
      const id = counters.posts
      messages.set(id, { text, deleted: false, pinned: false })
      counters.storedId = id
      return Promise.resolve(id)
    },
    edit: (_chatId, messageId, text) => {
      counters.edits += 1
      const msg = messages.get(messageId)
      if (msg === undefined || msg.deleted) {
        return Promise.reject(new Error("Bad Request: message to edit not found"))
      }
      if (msg.text === text) {
        counters.unchangedEdits += 1
        return Promise.resolve({ status: "unchanged" as const })
      }
      msg.text = text
      return Promise.resolve({ status: "edited" as const })
    },
    pin: (_chatId, messageId) => {
      const msg = messages.get(messageId)
      if (msg !== undefined && !msg.deleted) msg.pinned = true
      return Promise.resolve()
    },
  }
  const harness: SlotHarness = {
    kind: "BoardSlot",
    store,
    messages,
    transport,
    board: new TelegramTaskBoardManager(store, transport),
    progress: createTelegramCompactProgressCallback(key, transport, undefined, store),
    get storedId() { return counters.storedId },
    set storedId(v: number) { counters.storedId = v },
    get shownText() { return counters.shownText },
    set shownText(v: number) { counters.shownText = v },
    get posts() { return counters.posts },
    set posts(v: number) { counters.posts = v },
    get edits() { return counters.edits },
    set edits(v: number) { counters.edits = v },
    get unchangedEdits() { return counters.unchangedEdits },
    set unchangedEdits(v: number) { counters.unchangedEdits = v },
    get deletes() { return counters.deletes },
    set deletes(v: number) { counters.deletes = v },
  }
  harnesses.set(key, harness)
  return harness
}

function isVisible(harness: SlotHarness): boolean {
  if (harness.storedId <= 0) return false
  const msg = harness.messages.get(harness.storedId)
  return msg !== undefined && !msg.deleted
}

export const driver: Driver<TelegramSlotState> = {
  reset() {
    harnesses.clear()
  },
  async dispatch(key: string, event: Event) {
    const h = harnessFor(key)
    switch (event.type) {
      case "selectSlotKind":
        if (h.posts !== 0 || h.storedId !== 0 || isVisible(h)) return "refused"
        h.kind = event.kind
        return "accepted"
      case "updateSlot":
        if (event.text <= 0 || h.posts >= 1000 || h.edits >= 1000 || h.unchangedEdits >= 1000) return "refused"
        if (h.kind === "BoardSlot") {
          await h.board.render(key, [{ id: String(event.text), title: `task-${event.text}`, status: "running" }])
        } else {
          await h.progress(`status-${event.text}`)
        }
        h.shownText = event.text
        return "accepted"
      case "restartHost":
        h.board = new TelegramTaskBoardManager(h.store, h.transport)
        h.progress = createTelegramCompactProgressCallback(key, h.transport, undefined, h.store)
        return "accepted"
      case "userDeleteMessage": {
        if (!isVisible(h) || h.deletes >= 1000) return "refused"
        const msg = h.messages.get(h.storedId)
        if (msg !== undefined) {
          msg.deleted = true
          msg.pinned = false
        }
        h.deletes += 1
        return "accepted"
      }
    }
  },
  observe(key: string): Promise<TelegramSlotState> {
    const h = harnessFor(key)
    const visible = isVisible(h)
    const msg = h.storedId > 0 ? h.messages.get(h.storedId) : undefined
    return Promise.resolve({
      kind: h.kind,
      visible,
      storedId: h.storedId,
      pinned: visible && msg?.pinned === true,
      shownText: h.shownText,
      posts: h.posts,
      edits: h.edits,
      unchangedEdits: h.unchangedEdits,
      deletes: h.deletes,
    })
  },
}

export const options = { keys: ["slot-a", "slot-b"] }
