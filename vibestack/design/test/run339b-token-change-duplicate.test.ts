import { expect, test } from "vitest";
import { applyChanges, type Tokens } from "../tokens.ts";

test("one token path is changed once per change set", () => {
  const tokens = { radius: "1rem", font: { sans: "x", mono: "y" }, color: { light: {}, dark: {} } } as unknown as Tokens;
  const changes = [
    { path: "radius", value: "2rem", reason: "rounder" },
    { path: "radius", value: "3rem", reason: "rounder still" },
  ];
  expect(() => applyChanges(tokens, changes)).toThrow(/more than once/);
});
