import { expect, test } from "vitest"
import { syncDoc } from "../generate.ts"
import { parseTokens } from "../tokens.ts"

const theme = {
  background: "oklch(1 0 0)", foreground: "oklch(0 0 0)", card: "oklch(1 0 0)", "card-foreground": "oklch(0 0 0)",
  popover: "oklch(1 0 0)", "popover-foreground": "oklch(0 0 0)", primary: "oklch(0.3 0 0)", "primary-foreground": "oklch(1 0 0)",
  secondary: "oklch(0.9 0 0)", "secondary-foreground": "oklch(0 0 0)", muted: "oklch(0.9 0 0)", "muted-foreground": "oklch(0.3 0 0)",
  accent: "oklch(0.9 0 0)", "accent-foreground": "oklch(0 0 0)", destructive: "oklch(0.4 0 0)", "destructive-foreground": "oklch(1 0 0)",
  border: "oklch(0.8 0 0)", input: "oklch(0.5 0 0)", ring: "oklch(0.5 0 0)", ok: "oklch(0.4 0 0)", warn: "oklch(0.4 0 0)", info: "oklch(0.4 0 0)",
}
const base = { color: { light: theme, dark: theme }, radius: "0.5rem", font: { sans: "Inter", mono: "Mono" } }

test("a backslash before a pipe stays inside its table cell", () => {
  const tokens = parseTokens({ ...base, font: { sans: String.raw`A\|B`, mono: "Mono" } })
  const doc = syncDoc("<!-- tokens:start -->\n<!-- tokens:end -->\n", tokens)
  expect(doc).toContain(String.raw`| \`font.sans\` | A\\\|B |`)
  expect(doc).toContain("| `font.mono` | Mono |")
})
