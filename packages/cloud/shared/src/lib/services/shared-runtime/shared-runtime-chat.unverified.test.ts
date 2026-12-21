import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { ChannelType } from "@elizaos/core";
import { runWithCloudBindingsAsync } from "../../runtime/cloud-bindings";
import { personalSharedAgent } from "./personal-shared-agent";
import type { SharedTurnMessage } from "./run-shared-agent-turn";
import * as sharedMemoryStoreModule from "./shared-memory-store";
import { SharedRuntimeChatService } from "./shared-runtime-chat";

const SAVED_ENV_KEYS = [
  "CEREBRAS_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GROQ_API_KEY",
  "SHARED_MEMORY_TABLES_ENABLED",
  "SHARED_FACTS_ENABLED",
  "SHARED_RECALL_ENABLED",
] as const;

const savedEnv = new Map<string, string | undefined>();
for (const key of SAVED_ENV_KEYS) {
  savedEnv.set(key, process.env[key]);
}

afterEach(() => {
  for (const key of SAVED_ENV_KEYS) {
    const previous = savedEnv.get(key);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

describe("SharedRuntimeChatService unverifiedNetworkReply boundary", () => {
  for (const source of ["blooio", "imessage"] as const) {
    test(`fires on ${source} for all 4 doors without calling sharedTurnFactsContext / memory store`, async () => {
      for (const key of SAVED_ENV_KEYS) delete process.env[key];
      const memoryStoreSpy = spyOn(sharedMemoryStoreModule, "createSharedMemoryStore");
      try {
        const stored: SharedTurnMessage[] = [];
        const historyStore = {
          load: async () => [...stored],
          merge: async (_agentId: string, _channelId: string, messages: SharedTurnMessage[]) => {
            stored.push(...messages);
            return [...stored];
          },
        };
        const agent = personalSharedAgent({
          userId: "11111111-1111-4111-8111-111111111111",
          organizationId: "22222222-2222-4222-8222-222222222222",
        });
        const service = new SharedRuntimeChatService();

        const response = await runWithCloudBindingsAsync(
          {
            SHARED_MEMORY_TABLES_ENABLED: "true",
            SHARED_FACTS_ENABLED: "true",
            SHARED_RECALL_ENABLED: "true",
          },
          () =>
            service.bridge(
              agent,
              {
                jsonrpc: "2.0",
                id: 1,
                method: "message.send",
                params: {
                  text: "join slop",
                  roomId: agent.id,
                },
              },
              {
                funding: "platform",
                historyStore,
                channel: { type: ChannelType.DM, source },
              },
            ),
        );

        expect(response.error).toBeUndefined();
        expect(response.result).toMatchObject({
          text: "I can’t confirm a Network signup from this chat right now.",
          model: "none",
          degraded: false,
        });
        // Proves sharedTurnFactsContext / sharedTurnRecallContext were skipped before returning.
        expect(memoryStoreSpy).not.toHaveBeenCalled();
      } finally {
        memoryStoreSpy.mockRestore();
      }
    });
  }
});
