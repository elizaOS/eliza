import { describe, expect, test } from "vitest"
import {
  buildAccessContextPromise,
  buildCrossWorldConversationAccessContextPromise,
} from "../src/access-context.vibe"
import type { Memory } from "../src/types/memory.vibe"
import type { UUID } from "../src/types/primitives.vibe"
import type { IAgentRuntime } from "../src/types/runtime.vibe"

const AGENT_ID = "11111111-1111-4111-8111-111111111111" as UUID
const USER_ID = "22222222-2222-4222-8222-222222222222" as UUID
const ROOM_1 = "33333333-3333-4333-8333-333333333333" as UUID

function makeRuntime(overrides: Partial<IAgentRuntime> = {}): IAgentRuntime {
  return {
    agentId: AGENT_ID,
    getRoom: async () => null,
    getWorld: async () => null,
    getEntityById: async () => null,
    getRelationships: async () => [],
    getRoomsForParticipants: async () => [ROOM_1],
    getRoomsForParticipant: async () => [ROOM_1],
    ...overrides,
  } as unknown as IAgentRuntime
}

describe("access-context hardening", () => {
  test("buildAccessContext ignores prototype-inherited and getter-backed message.content.source", async () => {
    const runtime = makeRuntime()
    const protoContent = Object.create({ source: "spoofed-proto" })
    const resProto = await buildAccessContextPromise(runtime, {
      entityId: USER_ID,
      roomId: ROOM_1,
      content: protoContent,
    } as unknown as Memory)
    expect(resProto.source).toBeUndefined()

    const getterContent = {}
    Object.defineProperty(getterContent, "source", { enumerable: true, get: () => "spoofed-getter" })
    const resGetter = await buildAccessContextPromise(runtime, {
      entityId: USER_ID,
      roomId: ROOM_1,
      content: getterContent,
    } as unknown as Memory)
    expect(resGetter.source).toBeUndefined()

    // Own data property still works
    const resOwn = await buildAccessContextPromise(runtime, {
      entityId: USER_ID,
      roomId: ROOM_1,
      content: { source: "discord" },
    } as unknown as Memory)
    expect(resOwn.source).toBe("discord")
  })

  test("buildCrossWorldConversationAccessContext handles non-array/sparse room lists and freezes authorizedRoomIds", async () => {
    const runtimeNull = makeRuntime({
      getRoomsForParticipants: async () => null as unknown as UUID[],
      getRoomsForParticipant: async () => undefined as unknown as UUID[],
    })
    const resNull = await buildCrossWorldConversationAccessContextPromise(runtimeNull, {
      entityId: USER_ID,
      roomId: ROOM_1,
      content: { source: "web" },
    } as unknown as Memory)
    expect(resNull.authorizedRoomIds).toEqual([])
    expect(Object.isFrozen(resNull.authorizedRoomIds)).toBe(true)

    const sparse = new Array<UUID>(2)
    sparse[1] = ROOM_1
    const runtimeSparse = makeRuntime({
      getRoomsForParticipants: async () => [sparse[0]!, ROOM_1, 123 as unknown as UUID],
      getRoomsForParticipant: async () => sparse,
    })
    const resSparse = await buildCrossWorldConversationAccessContextPromise(runtimeSparse, {
      entityId: USER_ID,
      roomId: ROOM_1,
      content: { source: "web" },
    } as unknown as Memory)
    expect(resSparse.authorizedRoomIds).toEqual([ROOM_1])
    expect(Object.isFrozen(resSparse.authorizedRoomIds)).toBe(true)
  })
})
