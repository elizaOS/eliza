import { expect, it } from "vitest";
import {
  RuntimeDataMutations,
  type RuntimeDataMutationsHost,
} from "../src/runtime/data-mutations.vibe";
import type { Memory } from "../src/types/memory.vibe";
import type { UUID } from "../src/types/primitives.vibe";
import type { IAgentRuntime } from "../src/types/runtime.vibe";

const SECRET = "example-secret-value-0330c";
const agentId = "00000000-0000-4000-8000-000000000330" as UUID;
const roomId = "00000000-0000-4000-8000-000000000331" as UUID;
const memoryId = "00000000-0000-4000-8000-000000000332" as UUID;

function memoryWithSecret(): Memory {
  return {
    id: memoryId,
    agentId,
    entityId: agentId,
    roomId,
    content: {
      text: `the key is ${SECRET}`,
      attachments: [
        {
          id: "attachment-0330c",
          url: "https://example.invalid/file",
          title: "note",
          text: `attachment holds ${SECRET}`,
          description: `described with ${SECRET}`,
        },
      ],
    },
  } as Memory;
}

it("redacts known secrets on plural create, plural upsert, and update memory writes", async () => {
  const written: unknown[] = [];
  const runtime = {
    agentId,
    adapter: {
      createMemories: async (entries: unknown) => {
        written.push(entries);
        return [memoryId];
      },
      upsertMemories: async (entries: unknown) => {
        written.push(entries);
      },
      updateMemories: async (entries: unknown) => {
        written.push(entries);
      },
    },
  } as unknown as IAgentRuntime;
  const memo = { invalidate: () => undefined };
  const host = {
    invalidateTurnEntityDetails: () => undefined,
    invalidateTurnIdentityClusters: () => undefined,
    getSecretsForRedaction: () => ({ EXAMPLE_SECRET: SECRET }),
    roomMessagesMemo: () => memo,
    roomReadMemo: () => memo,
  } as unknown as RuntimeDataMutationsHost;
  const mutations = new RuntimeDataMutations(runtime, host);

  await mutations.createMemories([
    { memory: memoryWithSecret(), tableName: "messages" },
  ]);
  await mutations.upsertMemories([
    { memory: memoryWithSecret(), tableName: "messages" },
  ]);
  await mutations.updateMemories([
    { id: memoryId, content: memoryWithSecret().content },
  ]);

  expect(written).toHaveLength(3);
  expect(JSON.stringify(written)).not.toContain(SECRET);
});
