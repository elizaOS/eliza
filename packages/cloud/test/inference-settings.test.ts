import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { InferenceSettings } from "../src/profile/profile.schema.ts";

const decode = Schema.decodeUnknownOption(InferenceSettings);
const provider = { id: "main", baseUrl: "https://api.example.com", apiKeyEnv: "MAIN_API_KEY" };
const model = { id: "chat", provider: "main", upstreamModel: "chat-1", vision: false };

describe("InferenceSettings", () => {
  it("accepts each provider and model named once", () => {
    expect(decode({ providers: [provider], models: [model] })._tag).toBe("Some");
  });

  it("refuses a provider id named twice", () => {
    const other = { id: "main", baseUrl: "https://other.example.com", apiKeyEnv: "OTHER_API_KEY" };
    expect(decode({ providers: [provider, other], models: [model] })._tag).toBe("None");
  });

  it("refuses a model id named twice", () => {
    const other = { ...model, upstreamModel: "chat-2" };
    expect(decode({ providers: [provider], models: [model, other] })._tag).toBe("None");
  });
});
