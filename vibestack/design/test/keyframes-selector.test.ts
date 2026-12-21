import { describe, expect, it } from "vitest";
import { colorNames, parseTokens } from "../tokens.ts";

const tokens = (keyframes: Record<string, string>) => {
  const colors = Object.fromEntries(colorNames.map((name) => [name, "oklch(0.5 0.1 200)"]));
  return { color: { light: colors, dark: colors }, radius: "1rem", font: { sans: "sans", mono: "mono" }, keyframes };
};

describe("parseTokens keyframes", () => {
  it("refuses a stop that is no keyframe selector", () => {
    expect(() => parseTokens(tokens({ blink: "banana{opacity:0}" }))).toThrow("keyframes.blink: expected keyframe stops");
    expect(() => parseTokens(tokens({ blink: "150%{opacity:0}" }))).toThrow("keyframes.blink: expected keyframe stops");
  });

  it("still takes from, to and percentage stops", () => {
    expect(parseTokens(tokens({ blink: "from{opacity:0}50%{opacity:1}to{opacity:0}" })).keyframes.blink).toContain("50%");
    expect(parseTokens(tokens({ blink: "0%, 100% {opacity:0}" })).keyframes.blink).toContain("100%");
  });
});
