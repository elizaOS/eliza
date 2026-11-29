// spec/discord/coordination.md, "A durable turn claims a bounded speaker lease, budgets human and bot lanes independently, and reconciles already-stored replies"
import type { Memory, UUID } from "@elizaos/core"
import type { Driver } from "../../gen/discord__coordination.conformance.ts"
import type { DiscordCoordState, Event } from "../../gen/discord__coordination.ts"
import {
  DiscordService,
  type DiscordTurnCoordinator,
  type DiscordTurnRuntime,
} from "../../src/index.vibe"

let service = new DiscordService()
const coordinators = new Map<string, DiscordTurnCoordinator>()

function createMemoryRuntime(): DiscordTurnRuntime {
  const memories = new Map<UUID, Memory>()
  const agentId: UUID = "00000000-0000-4000-8000-000000000001"
  return {
    agentId,
    createMemory: (memory: Memory) => {
      const id: UUID = memory.id ?? `00000000-0000-4000-8000-${String(memories.size + 1).padStart(12, "0")}`
      memories.set(id, { ...memory, id })
      return Promise.resolve(id)
    },
    updateMemory: (patch) => {
      const existing = memories.get(patch.id)
      if (!existing) return Promise.resolve(false)
      memories.set(patch.id, {
        ...existing,
        ...(patch.content ? { content: patch.content } : {}),
        ...(patch.metadata ? { metadata: patch.metadata } : {}),
      })
      return Promise.resolve(true)
    },
    getMemoryById: (id: UUID) => Promise.resolve(memories.get(id) ?? null),
    getMemories: (params) => Promise.resolve(
      Array.from(memories.values()).filter((m) => !params.roomId || m.roomId === params.roomId),
    ),
  }
}

function coordinatorFor(key: string): DiscordTurnCoordinator {
  const existing = coordinators.get(key)
  if (existing !== undefined) return existing
  const suffix = key === "a" ? "1" : "2"
  const created = service.createTurnCoordinator(createMemoryRuntime(), {
    channelId: `channel-${key}`,
    edgeEpoch: `edge-${key}`,
    platformMessageId: `msg-${key}`,
    entityId: `00000000-0000-4000-8000-00000000001${suffix}`,
    roomId: `00000000-0000-4000-8000-00000000002${suffix}`,
    worldId: `00000000-0000-4000-8000-00000000003${suffix}`,
  })
  coordinators.set(key, created)
  return created
}

export const driver: Driver<DiscordCoordState> = {
  async reset() {
    await service.stop()
    service = new DiscordService()
    coordinators.clear()
  },
  dispatch(key: string, event: Event) {
    return coordinatorFor(key).dispatchEvent(event)
  },
  observe(key: string): Promise<DiscordCoordState> {
    return coordinatorFor(key).observe()
  },
  receive(key: string, raw: unknown) {
    return coordinatorFor(key).receivePayload(raw)
  },
}

export const options = { keys: ["a", "b"] }
