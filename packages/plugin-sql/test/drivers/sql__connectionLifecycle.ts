// spec/sql/connectionLifecycle.md, "Adapter lifecycle transitions preserve transaction, RLS, schema, and embedding invariants"
import type { UUID } from "@elizaos/core"
import type { Driver } from "../../gen/sql__connectionLifecycle.conformance.ts"
import type { ConnectionState, Event } from "../../gen/sql__connectionLifecycle.ts"
import {
  PGliteClientManager,
  PgDatabaseAdapter,
  PgliteDatabaseAdapter,
  type SqlExecutor,
} from "../../src/index.vibe"

const ENTITY_ID: UUID = "00000000-0000-4000-8000-000000000902"

function agentIdFor(key: string): UUID {
  return key === "sql-b"
    ? "00000000-0000-4000-8000-000000000903"
    : "00000000-0000-4000-8000-000000000901"
}

const poolAdmin = new PGliteClientManager({ dataDir: "memory://" })
const txPool = [
  new PGliteClientManager({ dataDir: "memory://" }),
  new PGliteClientManager({ dataDir: "memory://" }),
  new PGliteClientManager({ dataDir: "memory://" }),
  new PGliteClientManager({ dataDir: "memory://" }),
] as const
const allPools = [poolAdmin, ...txPool] as const
const busyManagers = new Set<PGliteClientManager>()

function makePooledExecutor(): SqlExecutor {
  return {
    query: (sql, params) => poolAdmin.query(sql, params),
    exec: (sql) => poolAdmin.exec(sql),
    transaction: async (fn) => {
      const target = txPool.find((mgr) => !busyManagers.has(mgr)) ?? txPool[0]
      busyManagers.add(target)
      try {
        return await target.transaction(fn)
      } finally {
        busyManagers.delete(target)
      }
    },
  }
}

interface PendingTx {
  release: () => void
  settled: Promise<void>
}

interface KeySlot {
  adapter: PgliteDatabaseAdapter | PgDatabaseAdapter | null
  pendingTxs: PendingTx[]
}

const slots = new Map<string, KeySlot>()

function slotFor(key: string): KeySlot {
  let slot = slots.get(key)
  if (!slot) {
    slot = { adapter: null, pendingTxs: [] }
    slots.set(key, slot)
  }
  return slot
}

async function drainTransactions(slot: KeySlot): Promise<void> {
  while (slot.pendingTxs.length > 0) {
    const tx = slot.pendingTxs.pop()!
    tx.release()
    await tx.settled.catch(() => undefined)
  }
}

function makeAdapter(key: string, backend: "PgBackend" | "PgliteBackend"): PgliteDatabaseAdapter | PgDatabaseAdapter {
  const agentId = agentIdFor(key)
  const exec = makePooledExecutor()
  const nonClosingManager = {
    isShuttingDown: () => false,
    initialize: () => poolAdmin.initialize(),
    getConnection: () => poolAdmin.getConnection(),
    query: (sql: string, params?: readonly unknown[]) => exec.query(sql, params),
    exec: (sql: string) => exec.exec(sql),
    transaction: <T>(fn: (tx: SqlExecutor) => Promise<T>) => exec.transaction(fn),
    close: () => Promise.resolve(),
  }
  if (backend === "PgBackend") {
    return new PgDatabaseAdapter(
      agentId,
      nonClosingManager as unknown as ConstructorParameters<typeof PgDatabaseAdapter>[1],
      { executor: exec },
    )
  }
  return new PgliteDatabaseAdapter(
    agentId,
    nonClosingManager as unknown as PGliteClientManager,
    exec,
  )
}

export const driver: Driver<ConnectionState> & AsyncDisposable = {
  async reset() {
    for (const slot of slots.values()) {
      await drainTransactions(slot)
    }
    slots.clear()
    for (const mgr of allPools) {
      await mgr.initialize()
    }
    await poolAdmin.exec("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;")
  },
  async dispatch(key: string, event: Event) {
    const slot = slotFor(key)
    if (event.type === "beginConnect") {
      if (slot.adapter && slot.adapter.getLifecycleController().getState().phase !== "Disconnected") {
        return "refused"
      }
      const next = makeAdapter(key, event.backend)
      const ok = next.getLifecycleController().beginConnect(event.backend)
      if (!ok) return "refused"
      slot.adapter = next
      return "accepted"
    }
    const adapter = slot.adapter
    if (!adapter) return "refused"

    if (event.type === "completeConnect") {
      if (adapter.getLifecycleController().getState().phase !== "Connecting") return "refused"
      try {
        await adapter.initialize(event.schemaVersion)
        return "accepted"
      } catch {
        return "refused"
      }
    }
    if (event.type === "failConnect") {
      return adapter.getLifecycleController().failConnect() ? "accepted" : "refused"
    }
    if (event.type === "beginTransaction") {
      const before = adapter.getLifecycleController().getState()
      if (
        before.phase !== "Ready" ||
        before.activeTransactions >= before.maxTransactions ||
        (event.withEntityScope && before.activeTransactions > 0)
      ) {
        return "refused"
      }
      let release!: () => void
      let entered!: () => void
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve
      })
      const holdPromise = new Promise<void>((resolve) => {
        release = resolve
      })
      let failed = false
      const settled = adapter
        .transaction(
          async () => {
            entered()
            await holdPromise
          },
          event.withEntityScope ? { entityContext: ENTITY_ID } : undefined,
        )
        .then(
          () => undefined,
          () => {
            failed = true
            entered()
          },
        )
      await enteredPromise
      if (failed) return "refused"
      slot.pendingTxs.push({ release, settled })
      return "accepted"
    }
    if (event.type === "endTransaction") {
      const tx = slot.pendingTxs.pop()
      if (!tx) return "refused"
      tx.release()
      await tx.settled
      return "accepted"
    }
    if (event.type === "pinEmbeddingSpace") {
      if (event.dim !== 384 && event.dim !== 768 && event.dim !== 1536) return "refused"
      if (adapter.getLifecycleController().getState().phase !== "Ready") return "refused"
      try {
        await adapter.ensureEmbeddingDimension(event.dim)
        return "accepted"
      } catch {
        return "refused"
      }
    }
    if (event.type === "beginShutdown") {
      return adapter.getLifecycleController().beginShutdown() ? "accepted" : "refused"
    }
    if (adapter.getLifecycleController().getState().phase !== "ShuttingDown") return "refused"
    try {
      await adapter.close()
      return "accepted"
    } catch {
      return "refused"
    }
  },
  observe(key: string): Promise<ConnectionState> {
    const adapter = slots.get(key)?.adapter ?? makeAdapter(key, "PgliteBackend")
    return Promise.resolve(adapter.getLifecycleController().getState())
  },
  async [Symbol.asyncDispose]() {
    for (const slot of slots.values()) {
      await drainTransactions(slot)
    }
    slots.clear()
    await Promise.all(allPools.map((mgr) => mgr.close().catch(() => undefined)))
  },
}

export const options = { keys: ["sql-a", "sql-b"] }
