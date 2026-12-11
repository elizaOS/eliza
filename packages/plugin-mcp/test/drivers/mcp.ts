// spec/mcp/index.md, "Story: Call an explicitly enabled server with valid tool arguments"; spec/mcp/index.md, "An invocation can be sent once only after its original schema accepts the arguments"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/mcp.conformance.ts"
import type { Event, McpInvocation } from "../../gen/mcp.ts"
import { createMcpInvocationSession, type McpInvocationSession } from "../../src/index.vibe"

interface Entity {
  readonly session: McpInvocationSession<string, never, never>
  invoked: number
}

const TOOL_SCHEMA = {
  type: "object",
  properties: { value: { type: "integer" } },
  required: ["value"],
  additionalProperties: false,
} as const

const entities = new Map<string, Entity>()

async function entityOf(key: string): Promise<Entity> {
  const existing = entities.get(key)
  if (existing !== undefined) return existing
  const holder = { invoked: 0 }
  const session = await Effect.runPromise(
    createMcpInvocationSession(key, TOOL_SCHEMA, () =>
      Effect.sync(() => {
        holder.invoked += 1
        return "ok"
      }),
    ),
  )
  const created: Entity = {
    session,
    get invoked() {
      return holder.invoked
    },
    set invoked(value: number) {
      holder.invoked = value
    },
  }
  entities.set(key, created)
  return created
}

export const driver: Driver<McpInvocation> = {
  reset() {
    entities.clear()
  },
  async dispatch(key: string, event: Event) {
    const entity = await entityOf(key)
    if (event.type === "observeArguments") {
      const candidate: Readonly<Record<string, unknown>> = event.valid ? { value: 42 } : { value: "invalid" }
      const exit = await Effect.runPromiseExit(entity.session.submitArguments(candidate))
      return exit._tag === "Success" ? "accepted" : "refused"
    }
    const before = entity.invoked
    const exit = await Effect.runPromiseExit(entity.session.authorizeAndInvoke())
    if (exit._tag !== "Success") return "refused"
    if (entity.invoked !== before + 1) throw new Error("Authorized invocation did not invoke remote tool exactly once")
    return "accepted"
  },
  async observe(key: string): Promise<McpInvocation> {
    const entity = await entityOf(key)
    return Effect.runPromise(entity.session.state())
  },
}

export const options: Options<McpInvocation> = {
  keys: ["mcp-a", "mcp-b"],
}
