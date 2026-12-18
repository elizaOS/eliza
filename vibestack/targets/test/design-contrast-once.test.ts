import { describe, expect, it } from "vitest";
import { colorNames, contrastIssues, type Tokens } from "../../design/tokens.ts";

describe("contrast issues", () => {
  it("reports a contrast failure once per pair", () => {
    const flat = Object.fromEntries(colorNames.map((name) => [name, "oklch(0.5 0 0)"]));
    const tokens = { color: { light: flat, dark: flat } } as unknown as Tokens;
    const issues = contrastIssues(tokens);
    const named = (issue: string) => issues.filter((each) => each.startsWith(issue)).length;
    expect(named("color.light.muted-foreground on muted:")).toBe(1);
    expect(named("color.light.muted-foreground on card:")).toBe(1);
    expect(named("color.dark.muted-foreground on muted:")).toBe(1);
  });
});
