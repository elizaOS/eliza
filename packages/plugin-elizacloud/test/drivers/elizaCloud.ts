// spec/elizaCloud/index.md, "Story: Read account state and use Cloud under my current connection"; spec/elizaCloud/index.md, "Credential authority binds the exact owner and service origin"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/elizaCloud.conformance.ts"
import type { CloudView } from "../../gen/elizaCloud.ts"
import { cloudConnectionMachine, type CloudConnectionMachine } from "../../src/index.vibe"

const sessions = new Map<string, CloudConnectionMachine>()

const sessionFor = (key: string): CloudConnectionMachine => {
  const existing = sessions.get(key)
  if (existing !== undefined) return existing
  const created = Effect.runSync(cloudConnectionMachine())
  sessions.set(key, created)
  return created
}

export const driver: Driver<CloudView> = {
  reset: () => { sessions.clear() },
  dispatch: (key, event) => Effect.runSync(sessionFor(key).step(event)) === undefined ? "refused" : "accepted",
  receive: (key, input) => Effect.runSync(sessionFor(key).receive(input)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(sessionFor(key).state()),
}

export const options: Options<CloudView> = { keys: ["owner-a", "owner-b"] }
