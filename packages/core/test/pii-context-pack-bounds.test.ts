// spec/core/privacy.md, "Story: Publish scrub completion only after durable privacy work"
import { describe, expect, it } from "vitest"
import {
  assembleContextPackPromise,
  sourcesFromRuntime,
  type PiiContextFragment,
  type PiiResolvedEntity,
} from "../src/security/pii-context-pack.vibe"
import { CorpusPseudonymMap } from "../src/security/pii-pseudonym-map.vibe"
import { ModelType } from "../src/types/model.vibe"
import type { Memory } from "../src/types/memory.vibe"
import type { UUID } from "../src/types/primitives.vibe"
import type { IAgentRuntime } from "../src/types/runtime.vibe"

const AGENT_ID = "00000000-0000-0000-0000-000000000001" as UUID
const ROOM_A = "00000000-0000-0000-0000-00000000000a" as UUID
const ROOM_B = "00000000-0000-0000-0000-00000000000b" as UUID
const ROOM_C = "00000000-0000-0000-0000-00000000000c" as UUID
const MEM_A = "00000000-0000-0000-0000-00000000010a" as UUID
const MEM_B = "00000000-0000-0000-0000-00000000010b" as UUID
const MEM_C = "00000000-0000-0000-0000-00000000010c" as UUID
const DOC_A = "00000000-0000-0000-0000-00000000020a" as UUID
const DOC_B = "00000000-0000-0000-0000-00000000020b" as UUID
const DOC_C = "00000000-0000-0000-0000-00000000020c" as UUID
const DOC_D = "00000000-0000-0000-0000-00000000020d" as UUID

function makeMemory(id: UUID, roomId: UUID, text: string): Memory {
  return {
    id,
    entityId: AGENT_ID,
    roomId,
    content: { text },
  }
}

describe('PII context pack room-scoping and input validation (spec/core/privacy.md, "Story: Publish scrub completion only after durable privacy work")', () => {
  it("enforces multi-room scope across memory, document, and message sources without leaking cross-room data", async () => {
    const memoryCalls: Array<{ roomId?: UUID }> = []
    const documentRoomIds: UUID[] = []
    let embeddingCalls = 0

    const runtime = {
      agentId: AGENT_ID,
      getService: (name: string) =>
        name === "documents"
          ? {
            searchDocuments: async (msg: Memory) => {
              documentRoomIds.push(msg.roomId)
              if (msg.roomId === ROOM_A) {
                return [
                  { id: DOC_A, roomId: ROOM_A, content: { text: "Doc from room A mentioning Alice" }, similarity: 0.9 },
                  { id: DOC_C, roomId: ROOM_C, content: { text: "SECRET doc from room C must never leak" }, similarity: 0.95 },
                  { id: DOC_D, roomId: 123 as unknown as UUID, content: { text: "SECRET malformed roomId doc" }, similarity: 0.8 },
                ]
              }
              if (msg.roomId === ROOM_B) {
                return [
                  { id: DOC_A, roomId: ROOM_A, content: { text: "Doc from room A mentioning Alice" }, similarity: 0.9 },
                  { id: DOC_B, content: { text: "Doc from room B mentioning Alice" }, similarity: 0.8 },
                ]
              }
              return [{ id: MEM_C, content: { text: "Leaked doc outside scope" } }]
            },
          }
          : null,
      getModel: (type: string) => (type === ModelType.TEXT_EMBEDDING ? async () => [0.1, 0.2] : undefined),
      useModel: async () => {
        embeddingCalls += 1
        return [0.1, 0.2]
      },
      searchMemories: async (params: { roomId?: UUID }) => {
        memoryCalls.push({ roomId: params.roomId })
        if (params.roomId === ROOM_A) {
          return [
            makeMemory(MEM_A, ROOM_A, "Memory in room A about Alice"),
            // Simulate a misbehaving adapter leaking a cross-room memory
            makeMemory(MEM_C, ROOM_C, "SECRET from room C must never leak"),
          ]
        }
        if (params.roomId === ROOM_B) {
          return [
            makeMemory(MEM_A, ROOM_A, "Memory in room A about Alice"),
            makeMemory(MEM_B, ROOM_B, "Memory in room B about Alice"),
          ]
        }
        // Unscoped query would return room C!
        return [
          makeMemory(MEM_A, ROOM_A, "Memory in room A about Alice"),
          makeMemory(MEM_C, ROOM_C, "SECRET from room C must never leak"),
        ]
      },
      adapter: {
        searchMessages: async (params: { offset: number }) => {
          if (params.offset > 0) return []
          return [
            { memory: makeMemory(MEM_A, ROOM_A, "Message in room A"), trigramSimilarity: 0.7 },
            { memory: makeMemory(MEM_C, ROOM_C, "SECRET message from room C"), trigramSimilarity: 0.9 },
          ]
        },
      },
    } as unknown as IAgentRuntime

    const sources = sourcesFromRuntime(runtime, { roomIds: [ROOM_A, ROOM_B, ROOM_A] })
    const pack = await assembleContextPackPromise(sources, {
      chunk: "Alice met Bob",
      candidates: [{ surfaceForm: "Alice", kind: "person" }],
      map: new CorpusPseudonymMap(),
      rulesetVersion: "v1",
    })

    expect(embeddingCalls).toBe(1)
    expect(memoryCalls).toEqual([{ roomId: ROOM_A }, { roomId: ROOM_B }])
    expect(documentRoomIds).toEqual([ROOM_A, ROOM_B])
    expect(pack.contextPack).toContain("Memory in room A about Alice")
    expect(pack.contextPack).toContain("Memory in room B about Alice")
    expect(pack.contextPack).toContain("Doc from room A mentioning Alice")
    expect(pack.contextPack).toContain("Doc from room B mentioning Alice")
    expect(pack.contextPack).toContain("Message in room A")
    expect(pack.contextPack).not.toContain("SECRET from room C")
    expect(pack.contextPack).not.toContain("SECRET message from room C")
    expect(pack.contextPack).not.toContain("SECRET doc from room C")
    expect(pack.contextPack).not.toContain("SECRET malformed roomId doc")
    // Deduplicated across rooms
    expect(pack.contextPack.split("Doc from room A mentioning Alice").length - 1).toBe(1)
    expect(pack.contextPack.split("Memory in room A about Alice").length - 1).toBe(1)
  })

  it("fails closed when options.roomIds is explicitly empty instead of widening to unscoped search", async () => {
    let memoryCalled = false
    let documentCalled = false
    let embeddingCalled = false

    const runtime = {
      agentId: AGENT_ID,
      getService: (name: string) =>
        name === "documents"
          ? {
            searchDocuments: async () => {
              documentCalled = true
              return [{ id: DOC_A, content: { text: "Unscoped secret doc" } }]
            },
          }
          : null,
      getModel: (type: string) => (type === ModelType.TEXT_EMBEDDING ? async () => [0.1] : undefined),
      useModel: async () => {
        embeddingCalled = true
        return [0.1]
      },
      searchMemories: async () => {
        memoryCalled = true
        return [makeMemory(MEM_C, ROOM_C, "Unscoped secret memory")]
      },
      adapter: {
        searchMessages: async () => [],
      },
    } as unknown as IAgentRuntime

    const sources = sourcesFromRuntime(runtime, { roomIds: [] })
    const pack = await assembleContextPackPromise(sources, {
      chunk: "Alice",
      candidates: [{ surfaceForm: "Alice", kind: "person" }],
      map: new CorpusPseudonymMap(),
      rulesetVersion: "v1",
    })

    expect(embeddingCalled).toBe(false)
    expect(memoryCalled).toBe(false)
    expect(documentCalled).toBe(false)
    expect(pack.contextPack).toBe("")
  })

  it("fails closed when options.roomIds contains only blank, invisible, or non-string entries", async () => {
    let memoryCalled = false
    let documentCalled = false
    let embeddingCalled = false
    let messageCalled = false

    const runtime = {
      agentId: AGENT_ID,
      getService: (name: string) =>
        name === "documents"
          ? {
            searchDocuments: async () => {
              documentCalled = true
              return [{ id: DOC_A, content: { text: "Unscoped secret doc" } }]
            },
          }
          : null,
      getModel: (type: string) => (type === ModelType.TEXT_EMBEDDING ? async () => [0.1] : undefined),
      useModel: async () => {
        embeddingCalled = true
        return [0.1]
      },
      searchMemories: async () => {
        memoryCalled = true
        return [makeMemory(MEM_C, ROOM_C, "Unscoped secret memory")]
      },
      adapter: {
        searchMessages: async () => {
          messageCalled = true
          return [{ memory: makeMemory(MEM_C, ROOM_C, "Unscoped secret message"), trigramSimilarity: 0.9 }]
        },
      },
    } as unknown as IAgentRuntime

    for (const invalidRoomIds of [
      [""],
      ["   "],
      ["\u200b"],
      [null, undefined, 123, ""],
    ]) {
      const sources = sourcesFromRuntime(runtime, {
        roomIds: invalidRoomIds as unknown as readonly UUID[],
      })
      expect(sources.searchMessages).toBeUndefined()
      const pack = await assembleContextPackPromise(sources, {
        chunk: "Alice",
        candidates: [{ surfaceForm: "Alice", kind: "person" }],
        map: new CorpusPseudonymMap(),
        rulesetVersion: "v1",
      })
      expect(pack.contextPack).toBe("")
    }

    expect(embeddingCalled).toBe(false)
    expect(memoryCalled).toBe(false)
    expect(documentCalled).toBe(false)
    expect(messageCalled).toBe(false)
  })

  it("rejects non-finite or out-of-range minEntityConfidence and entity.confidence without mutating the map", async () => {
    const map = new CorpusPseudonymMap()
    await expect(
      assembleContextPackPromise(
        {},
        {
          chunk: "Alice",
          candidates: [{ surfaceForm: "Alice", kind: "person" }],
          map,
          rulesetVersion: "v1",
          minEntityConfidence: Number.NaN,
        },
      ),
    ).rejects.toThrow(/confidence/i)

    await expect(
      assembleContextPackPromise(
        {},
        {
          chunk: "Alice",
          candidates: [{ surfaceForm: "Alice", kind: "person" }],
          map,
          rulesetVersion: "v1",
          minEntityConfidence: 1.5,
        },
      ),
    ).rejects.toThrow(/confidence/i)

    const badEntity: PiiResolvedEntity = {
      clusterId: "entity:1",
      kind: "person",
      aliases: ["Alice"],
      identities: [],
      confidence: Number.POSITIVE_INFINITY,
      evidence: ["resolver"],
    }
    await expect(
      assembleContextPackPromise(
        { resolveEntity: async () => [badEntity] },
        {
          chunk: "Alice",
          candidates: [{ surfaceForm: "Alice", kind: "person" }],
          map,
          rulesetVersion: "v1",
        },
      ),
    ).rejects.toThrow(/confidence/i)
    expect(map.assignmentFor("entity:1")).toBeUndefined()
  })

  it("rejects invisible-only candidate surfaceForm, lone surrogates in chunk/kind/ref, and invalid fragment origin", async () => {
    for (const badSurface of ["\u200b", "\u0000", "\u0301"]) {
      await expect(
        assembleContextPackPromise(
          {},
          {
            chunk: "hello",
            candidates: [{ surfaceForm: badSurface, kind: "person" }],
            map: new CorpusPseudonymMap(),
            rulesetVersion: "v1",
          },
        ),
      ).rejects.toThrow(/surface form/i)
    }

    await expect(
      assembleContextPackPromise(
        {},
        {
          chunk: "bad\ud800chunk",
          candidates: [{ surfaceForm: "Alice", kind: "person" }],
          map: new CorpusPseudonymMap(),
          rulesetVersion: "v1",
        },
      ),
    ).rejects.toThrow(/malformed Unicode/i)

    await expect(
      assembleContextPackPromise(
        {},
        {
          chunk: "Alice",
          candidates: [{ surfaceForm: "Alice", kind: "person\ud800" }],
          map: new CorpusPseudonymMap(),
          rulesetVersion: "v1",
        },
      ),
    ).rejects.toThrow(/malformed Unicode/i)

    await expect(
      assembleContextPackPromise(
        {
          searchDocuments: async () => [
            {
              text: "ok text",
              origin: "unknown-origin" as PiiContextFragment["origin"],
            },
          ],
        },
        {
          chunk: "Alice",
          candidates: [{ surfaceForm: "Alice", kind: "person" }],
          map: new CorpusPseudonymMap(),
          rulesetVersion: "v1",
        },
      ),
    ).rejects.toThrow(/origin/i)

    await expect(
      assembleContextPackPromise(
        {
          searchDocuments: async () => [
            {
              text: "ok text",
              origin: "document",
              ref: "ref\ud800bad",
            },
          ],
        },
        {
          chunk: "Alice",
          candidates: [{ surfaceForm: "Alice", kind: "person" }],
          map: new CorpusPseudonymMap(),
          rulesetVersion: "v1",
        },
      ),
    ).rejects.toThrow(/documents\[0\]\.ref/i)
  })

  it("preserves unscoped agent-wide search when roomIds is omitted and handles valid entities cleanly", async () => {
    const runtime = {
      agentId: AGENT_ID,
      getService: () => null,
      getModel: (type: string) => (type === ModelType.TEXT_EMBEDDING ? async () => [0.5] : undefined),
      useModel: async () => [0.5],
      searchMemories: async () => [
        makeMemory(MEM_A, ROOM_A, "Valid memory mentioning Alice"),
        { id: MEM_B, entityId: AGENT_ID, roomId: ROOM_B, content: undefined } as unknown as Memory,
      ],
    } as unknown as IAgentRuntime

    const sources = sourcesFromRuntime(runtime, {
      resolveEntity: async () => [
        {
          clusterId: "entity:alice",
          kind: "person",
          aliases: ["Alice Smith"],
          identities: [{ platform: "github", handle: "alice" }],
          confidence: 0.92,
          evidence: ["exact match"],
        },
      ],
    })

    const pack = await assembleContextPackPromise(sources, {
      chunk: "Alice met Bob",
      candidates: [{ surfaceForm: "Alice", kind: "person" }],
      map: new CorpusPseudonymMap(),
      rulesetVersion: "v1",
    })

    expect(pack.sourcesQueried).toEqual(["entities", "memories"])
    expect(pack.assignments.length).toBe(1)
    expect(pack.contextPack).toContain("entity:alice (person, confidence 0.92, identities: github:alice)")
    expect(pack.contextPack).toContain("Valid memory mentioning Alice")
  })

  it("rejects non-array pages and blank row identities from searchMessages with PII_CONTEXT_SOURCE_INVALID_PAGE", async () => {
    const nonArrayRuntime = {
      agentId: AGENT_ID,
      getService: () => null,
      getModel: () => undefined,
      adapter: {
        searchMessages: async () => null,
      },
    } as unknown as IAgentRuntime

    await expect(
      assembleContextPackPromise(sourcesFromRuntime(nonArrayRuntime, { roomIds: [ROOM_A] }), {
        chunk: "Alice",
        candidates: [{ surfaceForm: "Alice", kind: "person" }],
        map: new CorpusPseudonymMap(),
        rulesetVersion: "v1",
      }),
    ).rejects.toThrow(/non-array page/i)

    const blankIdRuntime = {
      agentId: AGENT_ID,
      getService: () => null,
      getModel: () => undefined,
      adapter: {
        searchMessages: async (params: { offset: number }) =>
          params.offset === 0
            ? [{ memory: makeMemory("   " as UUID, ROOM_A, "Blank id row"), trigramSimilarity: 0.8 }]
            : [],
      },
    } as unknown as IAgentRuntime

    await expect(
      assembleContextPackPromise(sourcesFromRuntime(blankIdRuntime, { roomIds: [ROOM_A] }), {
        chunk: "Alice",
        candidates: [{ surfaceForm: "Alice", kind: "person" }],
        map: new CorpusPseudonymMap(),
        rulesetVersion: "v1",
      }),
    ).rejects.toThrow(/unidentifiable row/i)
  })

  it("rejects non-finite or non-numeric fragment scores in assertFragment and strips non-finite scores from misbehaving runtime adapters", async () => {
    for (const badScore of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "0.5" as unknown as number,
    ]) {
      await expect(
        assembleContextPackPromise(
          {
            searchDocuments: async () => [
              {
                text: "Doc with invalid score",
                origin: "document",
                score: badScore,
              },
            ],
          },
          {
            chunk: "Alice",
            candidates: [{ surfaceForm: "Alice", kind: "person" }],
            map: new CorpusPseudonymMap(),
            rulesetVersion: "v1",
          },
        ),
      ).rejects.toThrow(/documents\[0\]\.score/i)
    }

    const runtime = {
      agentId: AGENT_ID,
      getService: (name: string) =>
        name === "documents"
          ? {
            searchDocuments: async () => [
              { id: DOC_A, roomId: ROOM_A, content: { text: "Scoped doc with NaN score" }, similarity: Number.NaN },
              { id: DOC_C, roomId: ROOM_C, content: { text: "Cross-room leaked doc" }, similarity: 0.9 },
            ],
          }
          : null,
      getModel: (type: string) => (type === ModelType.TEXT_EMBEDDING ? async () => [0.1] : undefined),
      useModel: async () => [0.1],
      searchMemories: async () => [
        { ...makeMemory(MEM_A, ROOM_A, "Memory with Infinity score"), similarity: Number.POSITIVE_INFINITY },
      ],
      adapter: {
        searchMessages: async (params: { offset: number }) =>
          params.offset === 0
            ? [{ memory: makeMemory(MEM_B, ROOM_A, "Message with -Infinity score"), trigramSimilarity: Number.NEGATIVE_INFINITY }]
            : [],
      },
    } as unknown as IAgentRuntime

    const sources = sourcesFromRuntime(runtime, { roomIds: [ROOM_A] })
    const docFragments = await sources.searchDocuments!("Alice")
    expect(docFragments).toEqual([{ text: "Scoped doc with NaN score", origin: "document", ref: DOC_A }])
    const memFragments = await sources.searchMemories!("Alice")
    expect(memFragments).toEqual([{ text: "Memory with Infinity score", origin: "memory", ref: MEM_A }])
    const msgFragments = await sources.searchMessages!("Alice")
    expect(msgFragments).toEqual([{ text: "Message with -Infinity score", origin: "message", ref: MEM_B }])

    const pack = await assembleContextPackPromise(sources, {
      chunk: "Alice",
      candidates: [{ surfaceForm: "Alice", kind: "person" }],
      map: new CorpusPseudonymMap(),
      rulesetVersion: "v1",
    })
    expect(pack.contextPack).toContain("Scoped doc with NaN score")
    expect(pack.contextPack).toContain("Memory with Infinity score")
    expect(pack.contextPack).toContain("Message with -Infinity score")
    expect(pack.contextPack).not.toContain("Cross-room leaked doc")
  })
})
