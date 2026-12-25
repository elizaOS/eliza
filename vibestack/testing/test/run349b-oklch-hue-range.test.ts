import { describe, expect, it } from "vitest";
import { colorNames, parseTokens } from "../../design/tokens.ts";

const tokens = (hue: string) => {
  const colors = Object.fromEntries(colorNames.map((name) => [name, `oklch(0.5 0.1 ${hue})`]));
  return { color: { light: colors, dark: colors }, radius: "1rem", font: { sans: "Inter", mono: "Mono" } };
};

describe("oklch hue", () => {
  it("reads no hue past the circle", () => {
    expect(() => parseTokens(tokens("999"))).toThrow(/oklch/);
    expect(() => parseTokens(tokens("360.5"))).toThrow(/oklch/);
    expect(parseTokens(tokens("360")).radius).toBe("1rem");
    expect(parseTokens(tokens("359.9")).radius).toBe("1rem");
    expect(parseTokens(tokens("090")).radius).toBe("1rem");
    expect(parseTokens(tokens("00")).radius).toBe("1rem");
    expect(() => parseTokens(tokens("0999"))).toThrow(/oklch/);
  });
});
