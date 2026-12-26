import { describe, expect, it } from "@effect/vitest"
import {
  createUniqueUuidOrThrow,
  resolveTrustedComponentSourceIdsPromise,
  withVisibleComponentsPromise,
} from "../src/entities.vibe"
import type { Entity, World } from "../src/types/environment.vibe"
import type { UUID } from "../src/types/primitives.vibe"
import type { IAgentRuntime } from "../src/types/runtime.vibe"

const AGENT_ID = "00000000-0000-0000-0000-000000000001" as UUID
const USER_ID = "00000000-0000-0000-0000-000000000002" as UUID
const ENTITY_ID = "00000000-0000-0000-0000-000000000003" as UUID

const mockRuntime = {
  agentId: AGENT_ID,
} as unknown as IAgentRuntime

describe("entities component visibility own-data hardening", () => {
  it("blocks prototype-inherited and getter-backed (TOCTOU) sourceEntityId on components", async () => {
    const inheritedComp = Object.create({ sourceEntityId: AGENT_ID })
    inheritedComp.type = "secret"

    let reads = 0
    const getterComp: Record<string, unknown> = { type: "toctou" }
    Object.defineProperty(getterComp, "sourceEntityId", {
      enumerable: true,
      get() {
        reads += 1
        return reads === 1 ? AGENT_ID : "00000000-0000-0000-0000-000000000999"
      },
    })

    const ownComp = { type: "visible", sourceEntityId: USER_ID }
    const sparse = new Array(4)
    sparse[0] = inheritedComp
    sparse[1] = getterComp
    sparse[2] = null
    sparse[3] = ownComp

    const entity = {
      id: ENTITY_ID,
      components: sparse,
    } as unknown as Entity

    const visible = await withVisibleComponentsPromise(
      mockRuntime,
      null,
      entity,
      USER_ID,
    )
    expect(visible.components?.map((c) => c.type)).toEqual(["visible"])
    expect(reads).toBe(0)
  })

  it("handles non-array or malformed components in resolveTrustedComponentSourceIds without throwing", async () => {
    const trusted = await resolveTrustedComponentSourceIdsPromise(
      mockRuntime,
      { id: "w1", metadata: [] } as unknown as World,
      "not-an-array" as unknown as NonNullable<Entity["components"]>,
    )
    expect(trusted.size).toBe(0)
  })

  it("rejects non-string or blank baseUserId in createUniqueUuid", () => {
    expect(() =>
      createUniqueUuidOrThrow(mockRuntime, null as unknown as string),
    ).toThrow(TypeError)
    expect(() => createUniqueUuidOrThrow(mockRuntime, "")).toThrow(TypeError)
    expect(() => createUniqueUuidOrThrow(mockRuntime, "   ")).toThrow(TypeError)
  })
})
