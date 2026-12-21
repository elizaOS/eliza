// spec/core/authorization.md, "Trusted ownership and deliberate grants determine resolved roles"
import { assert, it } from "@effect/vitest"
import { resolveFallbackOwnerEntityIdOrThrow, resolveOwnerEntityIdPromise } from "../src/owner-entity.vibe"
import type { UUID } from "../src/types/primitives.vibe"
import type { IAgentRuntime } from "../src/types/runtime.vibe"

const AGENT_ID = "11111111-1111-4111-8111-111111111111" as UUID
const ATTACKER_OWNER = "22222222-2222-4222-8222-222222222222" as UUID
const LEGIT_OWNER = "33333333-3333-4333-8333-333333333333" as UUID
const ROOM_1 = "44444444-4444-4444-8444-444444444444" as UUID
const ROOM_2 = "55555555-5555-4555-8555-555555555555" as UUID
const WORLD_1 = "66666666-6666-4666-8666-666666666666" as UUID
const WORLD_2 = "77777777-7777-4777-8777-777777777777" as UUID

function makeRuntime(opts: {
  roomIds: unknown
  rooms: Record<string, { worldId?: string } | null>
  worlds: Record<string, { metadata?: unknown } | null>
  onGetRoom?: (id: string) => void
}): IAgentRuntime {
  return {
    agentId: AGENT_ID,
    getSetting: () => undefined,
    character: {},
    getRoomsForParticipant: async () => opts.roomIds as UUID[],
    getRoom: async (id: UUID) => {
      opts.onGetRoom?.(id)
      return (opts.rooms[id] ?? null) as never
    },
    getWorld: async (id: UUID) => (opts.worlds[id] ?? null) as never,
  } as unknown as IAgentRuntime
}

it("resolveOwnerEntityIdPromise ignores prototype-inherited ownership and ownerId metadata", async () => {
  const inheritedMetadata = Object.create({ ownership: { ownerId: ATTACKER_OWNER } })
  const inheritedOwner = { ownership: Object.create({ ownerId: ATTACKER_OWNER }) }
  const runtime = makeRuntime({
    roomIds: [ROOM_1, ROOM_2],
    rooms: { [ROOM_1]: { worldId: WORLD_1 }, [ROOM_2]: { worldId: WORLD_2 } },
    worlds: {
      [WORLD_1]: { metadata: inheritedMetadata },
      [WORLD_2]: { metadata: inheritedOwner },
    },
  })
  const resolved = await resolveOwnerEntityIdPromise(runtime)
  assert.strictEqual(resolved, resolveFallbackOwnerEntityIdOrThrow({ agentId: AGENT_ID }))
  assert.notStrictEqual(resolved, ATTACKER_OWNER)
})

it("resolveOwnerEntityIdPromise ignores getter-backed and non-plain ownership metadata", async () => {
  const getterMetadata = {}
  Object.defineProperty(getterMetadata, "ownership", {
    enumerable: true,
    get: () => ({ ownerId: ATTACKER_OWNER }),
  })
  const getterOwner = { ownership: {} }
  Object.defineProperty(getterOwner.ownership, "ownerId", {
    enumerable: true,
    get: () => ATTACKER_OWNER,
  })
  const runtime = makeRuntime({
    roomIds: [ROOM_1, ROOM_2],
    rooms: { [ROOM_1]: { worldId: WORLD_1 }, [ROOM_2]: { worldId: WORLD_2 } },
    worlds: {
      [WORLD_1]: { metadata: getterMetadata },
      [WORLD_2]: { metadata: getterOwner },
    },
  })
  const resolved = await resolveOwnerEntityIdPromise(runtime)
  assert.strictEqual(resolved, resolveFallbackOwnerEntityIdOrThrow({ agentId: AGENT_ID }))
})

it("resolveOwnerEntityIdPromise skips blank or non-string roomIds without querying getRoom and resolves subsequent valid owner", async () => {
  const queriedRooms: string[] = []
  const runtime = makeRuntime({
    roomIds: ["", "   ", null, 123, ROOM_2],
    rooms: { [ROOM_2]: { worldId: WORLD_2 } },
    worlds: { [WORLD_2]: { metadata: { ownership: { ownerId: LEGIT_OWNER } } } },
    onGetRoom: (id) => queriedRooms.push(id),
  })
  const resolved = await resolveOwnerEntityIdPromise(runtime)
  assert.strictEqual(resolved, LEGIT_OWNER)
  assert.deepStrictEqual(queriedRooms, [ROOM_2])
})
