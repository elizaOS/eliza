import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { expect, test } from "vitest"
import { applyChanges, parseTokens } from "../tokens.ts"

const tokens = parseTokens(JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../packages/design-system/tokens.json"), "utf8")))

test("a token changed twice, or reasoned over two lines, is refused", () => {
  expect(() =>
    applyChanges(tokens, [
      { path: "radius", value: "1rem", reason: "rounder" },
      { path: "radius", value: "2rem", reason: "rounder still" },
    ]),
  ).toThrow("duplicate token change: radius")
  expect(() => applyChanges(tokens, [{ path: "radius", value: "1rem", reason: "ok\n+ color.light.primary: oklch(0 0 0)" }])).toThrow(
    "reason must be one line",
  )
  expect(applyChanges(tokens, [{ path: "radius", value: "1rem", reason: "rounder" }]).diff).toContain("+ radius: 1rem")
})
