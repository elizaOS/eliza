import { expect, test } from "vitest";
import { designSystem } from "../../design/eslint.ts";

const tokens = {
  color: { light: { background: "oklch(1 0 0)" }, dark: {} },
  font: { sans: "Inter" },
  text: {}, weight: {}, leading: {}, tracking: {}, z: {},
  rounded: {}, shadow: {}, dropShadow: {},
} as never;

function reports(value: string): unknown[] {
  const found: unknown[] = [];
  const config = designSystem({ tailwind: {}, tokens, entryPoint: "generated/theme.css" })[1] as {
    plugins: { "design-system": { rules: { "no-literal-colors": { create: (context: unknown) => { Literal: (node: unknown) => void } } } } };
  };
  const rule = config.plugins["design-system"].rules["no-literal-colors"].create({
    sourceCode: { getAllComments: () => [] },
    report: (problem: unknown) => found.push(problem),
  });
  rule.Literal({ type: "Literal", value, parent: { type: "Property", key: { name: "background" } } });
  return found;
}

test("a color word naming a file in a style url is no literal color", () => {
  expect(reports("url(red.png)")).toEqual([]);
  expect(reports('url("/img/blue.jpg") center')).toEqual([]);
  expect(reports("red")).toHaveLength(1);
  expect(reports("linear-gradient(red, blue)")).toHaveLength(1);
});
