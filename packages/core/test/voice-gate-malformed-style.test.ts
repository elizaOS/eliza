import { describe, expect, it } from "vitest";
import { buildVoiceGatePrompt } from "../src/security/voice-gate.vibe";
import type { IAgentRuntime } from "../src/types/runtime.vibe";

describe("buildVoiceGatePrompt malformed style guards", () => {
  it("does not throw on non-iterable style fields and does not split string styles into characters", () => {
    const nonIterableChar = {
      name: "Nova",
      style: { all: {} as unknown as string[], chat: 42 as unknown as string[] },
    } as IAgentRuntime["character"];
    const prompt1 = buildVoiceGatePrompt(nonIterableChar, "Hello there");
    expect(prompt1).toContain("You are Nova.");
    expect(prompt1).not.toContain("Your voice and tone:");

    const stringStyleChar = {
      name: "Nova",
      style: { all: "warm" as unknown as string[], chat: "direct" as unknown as string[] },
    } as IAgentRuntime["character"];
    const prompt2 = buildVoiceGatePrompt(stringStyleChar, "Hello there");
    expect(prompt2).not.toContain("- w\n");
    expect(prompt2).not.toContain("Your voice and tone:");

    const validChar = {
      name: "Nova",
      style: { all: ["concise"], chat: ["friendly"] },
    } as IAgentRuntime["character"];
    const prompt3 = buildVoiceGatePrompt(validChar, "Hello there");
    expect(prompt3).toContain("- concise");
    expect(prompt3).toContain("- friendly");
  });
});
