import { afterEach, describe, expect, test } from "bun:test";
import { getDefaultModels } from "../../eliza/config";
import { CEREBRAS_DEFAULT_TEXT_MODEL } from "../../models/catalog";
import { runWithCloudBindings } from "../../runtime/cloud-bindings";
import { resolveNetworkOpenTurnModel } from "./run-shared-agent-turn";

const SAVED_ENV_KEYS = [
  "CEREBRAS_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ELIZAOS_CLOUD_SMALL_MODEL",
  "NETWORK_OPEN_TURN_MODEL",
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

describe("Cerebras Qwen 3.8 27B model resolution for Network open turns", () => {
  test("selects fast Cerebras qwen-3.8-27b when CEREBRAS_API_KEY is configured even if ELIZAOS_CLOUD_SMALL_MODEL differs", () => {
    delete process.env.NETWORK_OPEN_TURN_MODEL;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    const resolved = runWithCloudBindings(
      {
        CEREBRAS_API_KEY: "test-cerebras-key-configured",
        ELIZAOS_CLOUD_SMALL_MODEL: "openai/gpt-4o-mini",
      },
      () => resolveNetworkOpenTurnModel(undefined),
    );
    expect(resolved).toBe(CEREBRAS_DEFAULT_TEXT_MODEL);
    expect(resolved).toBe("qwen-3.8-27b");
  });

  test("honors explicit NETWORK_OPEN_TURN_MODEL override when its provider is configured", () => {
    const resolved = runWithCloudBindings(
      {
        CEREBRAS_API_KEY: "test-cerebras-key-configured",
        NETWORK_OPEN_TURN_MODEL: "cerebras/qwen-3.8-27b",
      },
      () => resolveNetworkOpenTurnModel(undefined),
    );
    expect(resolved).toBe("cerebras/qwen-3.8-27b");
  });

  test("falls back cleanly to OpenRouter when Cerebras is unconfigured", () => {
    delete process.env.CEREBRAS_API_KEY;
    const resolved = runWithCloudBindings(
      {
        CEREBRAS_API_KEY: "",
        OPENROUTER_API_KEY: "test-openrouter-key-configured",
        ELIZAOS_CLOUD_SMALL_MODEL: "qwen-3.8-27b",
      },
      () => resolveNetworkOpenTurnModel(undefined),
    );
    expect(resolved).toBe("qwen-3.8-27b");
  });

  test("getDefaultModels reads Cloud Worker bindings for ELIZAOS_CLOUD_SMALL_MODEL", () => {
    delete process.env.ELIZAOS_CLOUD_SMALL_MODEL;
    const models = runWithCloudBindings(
      {
        ELIZAOS_CLOUD_SMALL_MODEL: "qwen-3.8-27b",
      },
      () => getDefaultModels(),
    );
    expect(models.small).toBe("qwen-3.8-27b");
  });
});
