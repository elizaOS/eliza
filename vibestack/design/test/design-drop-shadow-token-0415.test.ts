import { expect, it } from "vitest";
import { designSystem } from "../eslint.ts";
import type { Tokens } from "../tokens.ts";

const restrictFor = (dropShadow: Record<string, string>) => {
  const tokens = {
    color: { light: { primary: "oklch(0.45 0.2 277)" }, dark: {} },
    rounded: {},
    shadow: { sm: "0 1px 2px rgb(0 0 0 / 0.1)" },
    dropShadow,
    font: { sans: "Inter", mono: "JetBrains Mono" },
    text: {},
    weight: {},
    leading: {},
    tracking: {},
    z: {},
  } as unknown as Tokens;
  const entry = designSystem({ tailwind: {}, tokens, entryPoint: "theme.css" })[0]!;
  const rule = entry.rules["better-tailwindcss/no-restricted-classes"] as unknown as [
    string,
    { restrict: { pattern: string; message: string }[] },
  ];
  return rule[1].restrict;
};

it("refuses Tailwind drop-shadow sizes the tokens do not define", () => {
  const refused = (restrict: { pattern: string }[], className: string) =>
    restrict.some(({ pattern }) => new RegExp(pattern).test(className));

  const liftOnly = restrictFor({ lift: "0 8px 18px rgb(0 0 0 / 0.14)" });
  for (const className of ["drop-shadow-sm", "drop-shadow-md", "drop-shadow-lg", "drop-shadow-xl", "drop-shadow-2xl", "hover:drop-shadow-md", "drop-shadow-md!"])
    expect(refused(liftOnly, className), className).toBe(true);
  expect(refused(liftOnly, "drop-shadow-lift")).toBe(false);

  const declared = restrictFor({ sm: "0 1px 1px rgb(0 0 0 / 0.2)" });
  expect(refused(declared, "drop-shadow-sm")).toBe(false);
  expect(refused(declared, "drop-shadow-md")).toBe(true);
});
