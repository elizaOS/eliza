import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  getRelatedEntityIdsPromise,
  getVerifiedRelatedEntityIdsPromise,
  resolvePrimaryEntityIdPromise,
} from "../src/identity-clusters.vibe"
import { runWithTrajectoryContext } from "../src/trajectory-context.vibe"
import type { UUID } from "../src/types/primitives.vibe"
import type { IAgentRuntime } from "../src/types/runtime.vibe"

function makeRuntime(relService: unknown): IAgentRuntime {
  return {
    agentId: "agent-1" as UUID,
    getService: (name: string) => (name === "relationships" ? relService : null),
  } as unknown as IAgentRuntime
}

describe("identity-clusters hardening", () => {
  it.live("ignores non-callable resolver methods instead of throwing TypeError on .bind()", () =>
    Effect.promise(async () => {
      const entityId = "00000000-0000-0000-0000-000000000001" as UUID
      const runtime = makeRuntime({
        getMemberEntityIds: async () => [entityId],
        getVerifiedMemberEntityIds: true,
        resolvePrimaryEntityId: "not-a-function",
      })
      const verified = await getVerifiedRelatedEntityIdsPromise(runtime, entityId)
      expect(verified).toEqual([entityId])
      const primary = await resolvePrimaryEntityIdPromise(runtime, entityId)
      expect(primary).toBe(entityId)
    }),
  )

  it.live("filters non-string and blank elements returned by relationship resolvers", () =>
    Effect.promise(async () => {
      const a = "00000000-0000-0000-0000-000000000001" as UUID
      const b = "00000000-0000-0000-0000-000000000002" as UUID
      const runtime = makeRuntime({
        getMemberEntityIds: async () => [null, 42, "", "   ", b],
        getVerifiedMemberEntityIds: async () => [undefined, {}, b],
      })
      expect(await getRelatedEntityIdsPromise(runtime, a)).toEqual([a, b])
      expect(await getVerifiedRelatedEntityIdsPromise(runtime, a)).toEqual([a, b])
    }),
  )

  it.live("returns a fresh array copy from turnMemo so caller mutations do not corrupt cached lookups", () =>
    Effect.promise(async () => {
      const a = "00000000-0000-0000-0000-000000000001" as UUID
      const b = "00000000-0000-0000-0000-000000000002" as UUID
      const runtime = makeRuntime({
        getMemberEntityIds: async () => [b],
        getVerifiedMemberEntityIds: async () => [b],
      })
      const turnMemo = new Map<string, Promise<unknown>>()
      await runWithTrajectoryContext({ turnMemo }, async () => {
        const first = await getRelatedEntityIdsPromise(runtime, a)
        expect(first).toEqual([a, b])
        first.pop()
        const second = await getRelatedEntityIdsPromise(runtime, a)
        expect(second).toEqual([a, b])

        const v1 = await getVerifiedRelatedEntityIdsPromise(runtime, a)
        expect(v1).toEqual([a, b])
        v1.pop()
        const v2 = await getVerifiedRelatedEntityIdsPromise(runtime, a)
        expect(v2).toEqual([a, b])
      })
    }),
  )
})
