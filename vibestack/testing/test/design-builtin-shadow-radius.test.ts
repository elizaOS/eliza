import { expect, test } from "vitest";
import { designSystem } from "../../design/eslint.ts";

const base = {
  color: { light: { background: "oklch(1 0 0)" }, dark: {} },
  font: { sans: "Inter" },
  text: {}, weight: {}, leading: {}, tracking: {}, z: {},
  rounded: {}, shadow: {}, dropShadow: {},
};
function restricted(tokens: object, className: string): boolean {
  const config = designSystem({ tailwind: {}, tokens: tokens as never, entryPoint: "generated/theme.css" })[0] as {
    rules: { "better-tailwindcss/no-restricted-classes": [string, { restrict: { pattern: string }[] }] } };
  return config.rules["better-tailwindcss/no-restricted-classes"][1].restrict
    .some(({ pattern }) => new RegExp(pattern).test(className));
}

test("Tailwind's own shadow and radius names need a token too", () => {
  for (const name of ["shadow-none", "shadow-inner", "rounded-none", "rounded-full"])
    expect(restricted(base, name)).toBe(true);
  const declared = { ...base, rounded: { full: "999px" }, shadow: { none: "none" } };
  expect(restricted(declared, "rounded-full")).toBe(false);
  expect(restricted(declared, "shadow-none")).toBe(false);
});
