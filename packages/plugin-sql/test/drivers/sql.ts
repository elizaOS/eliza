// spec/sql/index.md, "An attached SQL adapter serves scoped reads and mutations only while ready and open"
import type { Driver } from "../../gen/sql.conformance.ts"
import type { Event, SqlAdapterState } from "../../gen/sql.ts"
import { PGlite } from "@electric-sql/pglite"
import { vector } from "@electric-sql/pglite/vector"
import { Effect } from "effect"
import {
  CORE_SCHEMA_MIGRATION,
  createPgliteClient,
  prepareSqlClient,
  SQL_TENANT_TABLES,
  SqlAdapterSessionController,
  type SqlQueryClient,
} from "../../src/index.vibe"

let sharedClientPromise: Promise<SqlQueryClient> | undefined

function getSharedClient(): Promise<SqlQueryClient> {
  if (!sharedClientPromise) {
    sharedClientPromise = (async () => {
      const db = await PGlite.create({ extensions: { vector } })
      const client = createPgliteClient(db)
      await Effect.runPromise(prepareSqlClient(client, SQL_TENANT_TABLES, [CORE_SCHEMA_MIGRATION], true))
      return client
    })()
  }
  return sharedClientPromise
}

const sessions = new Map<string, SqlAdapterSessionController>()

async function getOrCreate(key: string): Promise<SqlAdapterSessionController> {
  const existing = sessions.get(key)
  if (existing) return existing
  const client = await getSharedClient()
  const created = new SqlAdapterSessionController(client)
  sessions.set(key, created)
  return created
}

export const driver: Driver = {
  async reset() {
    for (const controller of sessions.values()) {
      await controller.closeIfOpen()
    }
    sessions.clear()
    if (sharedClientPromise) {
      const client = await sharedClientPromise
      await client.exec("TRUNCATE eliza_caches")
    }
  },
  async dispatch(key: string, event: Event) {
    const controller = await getOrCreate(key)
    const outcome = await Effect.runPromise(Effect.exit(controller.step(event)))
    return outcome._tag === "Success" ? "accepted" : "refused"
  },
  async observe(key: string): Promise<SqlAdapterState> {
    return (await getOrCreate(key)).getState()
  },
}

export const options = { keys: ["sql-a", "sql-b"] }
