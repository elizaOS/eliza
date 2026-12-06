// spec/googleWorkspace/index.md, "Story: Use only the Google account and permissions I connected"; spec/googleWorkspace/index.md, "An OAuth connection advances monotonically through connect, callback, refresh and revocation"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/googleWorkspace.conformance.ts"
import type { WorkspaceConnection } from "../../gen/googleWorkspace.ts"
import { workspaceConnectionModel, type WorkspaceConnectionModel } from "../../src/index.vibe"

const sessions = new Map<string, WorkspaceConnectionModel>()

const sessionFor = (key: string): WorkspaceConnectionModel => {
  const existing = sessions.get(key)
  if (existing !== undefined) return existing
  const created = Effect.runSync(workspaceConnectionModel())
  sessions.set(key, created)
  return created
}

export const driver: Driver<WorkspaceConnection> = {
  reset: () => { sessions.clear() },
  dispatch: (key, event) => Effect.runSync(sessionFor(key).step(event)) === undefined ? "refused" : "accepted",
  receive: (key, input) => Effect.runSync(sessionFor(key).receive(input)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(sessionFor(key).state()),
}

export const options: Options<WorkspaceConnection> = { keys: ["work-account", "personal-account"] }
