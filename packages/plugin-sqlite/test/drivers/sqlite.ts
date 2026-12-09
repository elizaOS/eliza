// spec/sqlite/index.md, "A SQLite session fences competing writers with monotonic leases and atomic transactions"
import type { Driver } from "../../gen/sqlite.conformance.ts"
import type { Event, SqliteSession } from "../../gen/sqlite.ts"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { SqliteSessionController } from "../../src/index.vibe"

interface SessionInstance {
  readonly dir: string
  readonly controller: SqliteSessionController
}

const sessions = new Map<string, SessionInstance>()

function getOrCreate(key: string): SessionInstance {
  const existing = sessions.get(key)
  if (existing) return existing
  const dir = mkdtempSync(join(tmpdir(), `eliza-sqlite-driver-${key}-`))
  const controller = new SqliteSessionController(join(dir, "agent.sqlite"))
  const created: SessionInstance = { dir, controller }
  sessions.set(key, created)
  return created
}

export const driver: Driver = {
  reset() {
    for (const instance of sessions.values()) {
      instance.controller.closeIfOpen()
      rmSync(instance.dir, { recursive: true, force: true })
    }
    sessions.clear()
    return Promise.resolve()
  },
  async dispatch(key: string, event: Event) {
    const instance = getOrCreate(key)
    const outcome = await Effect.runPromise(Effect.exit(instance.controller.step(event)))
    return outcome._tag === "Success" ? "accepted" : "refused"
  },
  observe(key: string): Promise<SqliteSession> {
    return Promise.resolve(getOrCreate(key).controller.getState())
  },
}

export const options = { keys: ["db-a", "db-b"] }
