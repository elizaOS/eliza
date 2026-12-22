import { describe, expect, it } from "vitest";
import {
  callModelWithValidationPromise,
  SchemaValidationFailedError,
} from "../src/runtime/validated-model-call.vibe";
import type { IAgentRuntime } from "../src/types/runtime.vibe";

const okSchema = {
  type: "object" as const,
  required: ["ok"],
  properties: { ok: { type: "boolean" as const } },
};

describe("validated-model-call handler metadata and structured object serialization", () => {
  it("honors explicit metadata.local=false on providers matching local name patterns", async () => {
    let calls = 0;
    const runtime = {
      models: new Map([
        [
          "TEXT_SMALL",
          [
            {
              provider: "ollama-cloud",
              priority: 10,
              metadata: { local: false },
              handler: async () => "",
            },
          ],
        ],
      ]),
      useModel: async () => {
        calls += 1;
        return calls === 1 ? "not json" : JSON.stringify({ ok: true });
      },
    } as unknown as IAgentRuntime;

    const res = await callModelWithValidationPromise(runtime, {
      modelType: "TEXT_SMALL",
      params: { prompt: "hi" },
      schema: okSchema,
    });
    expect(res.attempts).toBe(2);
    expect(res.parsed).toEqual({ ok: true });
  });

  it("honors explicit metadata.local=true for custom local providers without prepareModelAttempt", async () => {
    const runtime = {
      models: new Map([
        [
          "TEXT_SMALL",
          [
            {
              provider: "custom-remote",
              priority: 20,
              handler: async (): Promise<string> => "",
            },
            {
              provider: "edge-runner",
              priority: 10,
              metadata: { local: true },
              handler: async (): Promise<string> => "",
            },
          ],
        ],
      ]),
      useModel: async () => "plain local prose",
    } as unknown as IAgentRuntime;

    const res = await callModelWithValidationPromise(runtime, {
      modelType: "TEXT_SMALL",
      provider: "edge-runner",
      params: { prompt: "hi" },
      schema: okSchema,
    });
    expect(res.attempts).toBe(1);
    expect(res.rawResponse).toBe("plain local prose");
    expect(res.parsed).toEqual({});
  });

  it("serializes structured object model outputs as JSON instead of [object Object] and handles circular objects safely", async () => {
    const models = new Map([
      [
        "OBJECT_SMALL",
        [{ provider: "openai", priority: 10, handler: async (): Promise<Record<string, unknown>> => ({}) }],
      ],
    ]);
    const runtime = {
      models,
      useModel: async () => ({ ok: true }),
    } as unknown as IAgentRuntime;

    const res = await callModelWithValidationPromise(runtime, {
      modelType: "OBJECT_SMALL",
      params: { prompt: "structured" },
      schema: okSchema,
    });
    expect(res.attempts).toBe(1);
    expect(res.parsed).toEqual({ ok: true });
    expect(res.rawResponse).toBe('{"ok":true}');

    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const circularRuntime = {
      models,
      useModel: async () => circular,
    } as unknown as IAgentRuntime;

    await expect(
      callModelWithValidationPromise(circularRuntime, {
        modelType: "OBJECT_SMALL",
        params: { prompt: "circular" },
        schema: okSchema,
        maxRerolls: 0,
      }),
    ).rejects.toBeInstanceOf(SchemaValidationFailedError);
  });
});
