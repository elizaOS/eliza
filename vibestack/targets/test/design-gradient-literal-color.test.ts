import { describe, expect, it } from "vitest";
import { designSystem } from "../../design/eslint.ts";

describe("design literal colors", () => {
  it("refuses a literal color in a gradient outside a style, but not token colors", () => {
    const tokens = {
      color: { light: { primary: "oklch(0.5 0.1 250)" }, dark: {} }, rounded: {}, shadow: {}, dropShadow: {},
      font: { sans: "sans", mono: "mono" }, text: {}, weight: {}, leading: {}, tracking: {}, z: {},
    };
    const config = designSystem({ tailwind: {}, tokens: tokens as never, entryPoint: "theme.css" });
    const rule = (config[1] as never as { plugins: Record<string, { rules: Record<string, { create(context: unknown): Record<string, (node: unknown) => void> }> }> })
      .plugins["design-system"]!.rules["no-literal-colors"]!;
    const reported: unknown[] = [];
    const visitor = rule.create({ sourceCode: { getAllComments: () => [] }, report: (problem: unknown) => reported.push(problem) });
    visitor.Literal!({ type: "Literal", value: "linear-gradient(red, blue)" });
    visitor.Literal!({ type: "Literal", value: "linear-gradient(var(--primary), var(--accent))" });
    expect(reported).toHaveLength(1);
  });
});
