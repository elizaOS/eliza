import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { designSystem } from "../../design/eslint.ts";
import { parseTokens } from "../../design/tokens.ts";

const tokens = parseTokens(JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../packages/design-system/tokens.json"), "utf8")));

describe("design entry point padding", () => {
  it("hands the tailwind plugin the entry point without its padding", () => {
    const [entry] = designSystem({ tailwind: {}, tokens, entryPoint: " generated/theme.css " });
    expect((entry as any).settings["better-tailwindcss"].entryPoint).toBe("generated/theme.css");
  });
  it("leaves an unpadded entry point as spelled", () => {
    const [entry] = designSystem({ tailwind: {}, tokens, entryPoint: "generated/theme.css" });
    expect((entry as any).settings["better-tailwindcss"].entryPoint).toBe("generated/theme.css");
  });
});
