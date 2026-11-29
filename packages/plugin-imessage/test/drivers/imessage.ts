// spec/imessage/index.md, "The native cursor commits rows in order, with bounded persistence and attachment retries"
import type { IAgentRuntime, Memory, UUID } from "@elizaos/core"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { Driver, Options } from "../../gen/imessage.conformance.ts"
import { initial, type Event, type IMessageCursor } from "../../gen/imessage.ts"
import { connectIMessageAccount, type ConnectedIMessageAccount } from "../../src/service.vibe"

const AGENT_ID: UUID = "00000000-0000-0000-0000-000000000001"
const APPLE_DATE = 700_000_000_000_000_000

interface KeySlot {
  dir: string
  dbPath: string
  db: DatabaseSync
  account: ConnectedIMessageAccount | null
  cache: Map<string, unknown>
  failNextMemoryWrite: boolean
}

const slots = new Map<string, KeySlot>()

function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT DEFAULT 'iMessage');
    CREATE TABLE IF NOT EXISTS chat (ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT, display_name TEXT, style INTEGER, service_name TEXT, last_read_message_timestamp INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS message (
      ROWID INTEGER PRIMARY KEY,
      guid TEXT,
      text TEXT,
      attributedBody BLOB,
      date INTEGER,
      date_read INTEGER DEFAULT 0,
      date_edited INTEGER DEFAULT 0,
      date_retracted INTEGER DEFAULT 0,
      is_from_me INTEGER,
      is_read INTEGER DEFAULT 1,
      is_sent INTEGER DEFAULT 1,
      is_delivered INTEGER DEFAULT 1,
      service TEXT,
      handle_id INTEGER,
      associated_message_type INTEGER DEFAULT 0,
      associated_message_guid TEXT,
      associated_message_emoji TEXT,
      item_type INTEGER DEFAULT 0,
      reply_to_guid TEXT,
      cache_has_attachments INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS chat_message_join (chat_id INTEGER, message_id INTEGER);
    CREATE TABLE IF NOT EXISTS chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE IF NOT EXISTS attachment (ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, uti TEXT, transfer_name TEXT, total_bytes INTEGER, is_sticker INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS message_attachment_join (message_id INTEGER, attachment_id INTEGER);
    INSERT OR IGNORE INTO handle (ROWID, id, service) VALUES (1, '+15551234567', 'iMessage');
    INSERT OR IGNORE INTO chat (ROWID, guid, chat_identifier, display_name, style, service_name, last_read_message_timestamp) VALUES (1, 'iMessage;-;+15551234567', '+15551234567', NULL, 45, 'iMessage', 0);
  `)
}

function makeSlot(key: string): KeySlot {
  const dir = mkdtempSync(join(tmpdir(), `eliza-imessage-drv-${key}-`))
  const dbPath = join(dir, "chat.db")
  const db = new DatabaseSync(dbPath)
  initSchema(db)
  return {
    dir,
    dbPath,
    db,
    account: null,
    cache: new Map<string, unknown>(),
    failNextMemoryWrite: false,
  }
}

async function ensureConnected(key: string): Promise<{ slot: KeySlot; account: ConnectedIMessageAccount }> {
  let slot = slots.get(key)
  if (!slot) {
    slot = makeSlot(key)
    slots.set(key, slot)
  }
  if (!slot.account) {
    slot.cache.clear()
    slot.cache.set(`imessage:native:cursor:drv-${key}:${slot.dbPath}`, 0)
    const activeSlot = slot
    const runtime = {
      agentId: AGENT_ID,
      getCache: <T>(cacheKey: string) => Promise.resolve(activeSlot.cache.get(cacheKey) as T | undefined),
      setCache: (cacheKey: string, value: unknown) => {
        activeSlot.cache.set(cacheKey, value)
        return Promise.resolve(true)
      },
      ensureConnection: () => Promise.resolve(),
      createMemory: (memory: Memory) => {
        if (activeSlot.failNextMemoryWrite) return Promise.reject(new Error("Simulated persistence failure"))
        return Promise.resolve(memory.id ?? AGENT_ID)
      },
      emitEvent: () => Promise.resolve(),
      registerMessageConnector: () => undefined,
      registerSendHandler: () => undefined,
    } as unknown as IAgentRuntime
    slot.account = await Effect.runPromise(
      connectIMessageAccount(runtime, {
        accountId: `drv-${key}`,
        transport: { kind: "native", database: slot.dbPath, pollIntervalMs: 0 },
        policy: {
          directMode: "IMessageOpenDm",
          groupMode: "IMessageOpenGroup",
          directMatched: false,
          groupMatched: false,
          paired: false,
          pairingOffered: false,
          automaticReply: false,
          passive: true,
        },
        directSenders: new Set(),
        groupSenders: new Set(),
      }),
    )
    await Effect.runPromise(slot.account.pollOnce())
  }
  return { slot, account: slot.account }
}

export const options: Options = {
  keys: ["a", "b"],
}

export const driver: Driver & AsyncDisposable = {
  async reset() {
    for (const slot of slots.values()) {
      if (slot.account) {
        await Effect.runPromise(slot.account.stop())
        slot.account = null
      }
      slot.db.exec("DELETE FROM message_attachment_join; DELETE FROM chat_message_join; DELETE FROM message;")
      slot.cache.clear()
      slot.failNextMemoryWrite = false
    }
  },
  async [Symbol.asyncDispose]() {
    for (const slot of slots.values()) {
      if (slot.account) {
        await Effect.runPromise(slot.account.stop())
        slot.account = null
      }
      slot.db.close()
      rmSync(slot.dir, { recursive: true, force: true })
    }
    slots.clear()
  },
  async dispatch(key: string, event: Event) {
    const { slot, account } = await ensureConnected(key)
    const before = await Effect.runPromise(account.getCursor())
    if (event.nativeResult === "IMessageNativeRetryMedia" && before.tolerateMissingMedia) {
      return "refused"
    }
    slot.db.exec("DELETE FROM message_attachment_join; DELETE FROM chat_message_join; DELETE FROM message;")
    const isSelfAuthored = event.nativeResult === "IMessageNativeSkipped" ? 1 : 0
    const hasAttachments = event.nativeResult === "IMessageNativeRetryMedia" ? 1 : 0
    slot.db
      .prepare(
        "INSERT INTO message (ROWID, guid, text, date, is_from_me, service, handle_id, cache_has_attachments) VALUES (?, ?, ?, ?, ?, 'iMessage', 1, ?)",
      )
      .run(event.rowId, `guid-${event.rowId}`, `msg-${event.rowId}`, APPLE_DATE + event.rowId, isSelfAuthored, hasAttachments)
    slot.db.prepare("INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, ?)").run(event.rowId)
    slot.failNextMemoryWrite = event.nativeResult === "IMessageNativeRetryWrite"
    let renamedAttachmentTable = false
    if (event.nativeResult === "IMessageNativeRetryMedia") {
      slot.db.exec("ALTER TABLE message_attachment_join RENAME TO message_attachment_join_offline;")
      renamedAttachmentTable = true
    }
    try {
      await Effect.runPromise(account.pollOnce())
      const after = await Effect.runPromise(account.getCursor())
      const changed =
        after.committedRow !== before.committedRow ||
        after.retryRow !== before.retryRow ||
        after.writeAttempts !== before.writeAttempts ||
        after.mediaAttempts !== before.mediaAttempts ||
        after.tolerateMissingMedia !== before.tolerateMissingMedia
      return changed ? "accepted" : "refused"
    } catch {
      return "refused"
    } finally {
      slot.failNextMemoryWrite = false
      if (renamedAttachmentTable) {
        slot.db.exec("ALTER TABLE message_attachment_join_offline RENAME TO message_attachment_join;")
      }
    }
  },
  async observe(key: string): Promise<IMessageCursor> {
    const slot = slots.get(key)
    if (!slot?.account) return initial
    return Effect.runPromise(slot.account.getCursor())
  },
}
