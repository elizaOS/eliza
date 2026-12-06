// spec/googleWorkspace/index.md, "Story: Use only the Google account and permissions I connected"; spec/googleWorkspace/index.md, "An OAuth connection advances monotonically through connect, callback, refresh and revocation"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/googleWorkspace.conformance.ts"
import type { WorkspaceConnection } from "../../gen/googleWorkspace.ts"
import { workspaceConnectionModel, type WorkspaceConnectionModel } from "../../src/index.vibe"

const accounts = new Map<string, WorkspaceConnectionModel>()

function accountFor(key: string): WorkspaceConnectionModel {
  let model = accounts.get(key)
  if (!model) {
    model = Effect.runSync(workspaceConnectionModel())
    accounts.set(key, model)
  }
  return model
}

export const driver: Driver<WorkspaceConnection> = {
  reset() { accounts.clear() },
  observe(key) { return Effect.runSync(accountFor(key).state()) },
  dispatch(key, event) { return Effect.runSync(accountFor(key).step(event)) !== undefined ? "accepted" : "refused" },
  receive(key, input) { return Effect.runSync(accountFor(key).receive(input)) !== undefined ? "accepted" : "refused" },
}

export const options: Options<WorkspaceConnection> = { keys: ["work-account", "personal-account"] }
