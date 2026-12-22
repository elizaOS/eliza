import { type Tokens, contrastIssues, leaves } from "./tokens.ts"

export function designText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim()
}

export function designTokens<T>(value: T, freeForm = false): T {
  // Identifier keys and known value fields (colors, lengths, durations)
  // are spelling-normalised; free-form strings (font names, content,
  // keyframes) keep their exact bytes. Duplicate canonical keys fail
  // loudly instead of silently dropping a token.
  if (typeof value === "string") return (freeForm ? value.trim() : designText(value)) as T
  if (Array.isArray(value)) return value.map((entry) => designTokens(entry, freeForm)) as T
  if (value !== null && typeof value === "object") {
    const plain: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      const canonical = designText(key)
      if (Object.prototype.hasOwnProperty.call(plain, canonical)) throw new Error(`duplicate design token key: ${canonical}`)
      plain[canonical] = designTokens(entry, freeForm || canonical === "font" || canonical === "content" || canonical === "keyframes")
    }
    return plain as T
  }
  return value
}

const block = (selector: string, lines: string[], indent = "") =>
  `${indent}${selector} {\n${lines.map((line) => `${indent}  ${line}\n`).join("")}${indent}}\n`
const vars = (prefix: string, values: Record<string, string>) => Object.entries(values).map(([name, value]) => `--${prefix}${name}: ${value};`)
// Every color the light theme names, in its order; a color the dark theme leaves out keeps its light value.
const names = (tokens: Tokens) => Object.keys(tokens.color.light)
const scheme = (tokens: Tokens, theme: "light" | "dark") =>
  [`color-scheme: ${theme};`, ...names(tokens).filter((name) => name in tokens.color[theme]).map((name) => `--${name}: ${tokens.color[theme][name]};`)]
/** A font size, and the line height and letter spacing Tailwind sets with it where the size gives them. */
const sizes = (tokens: Tokens) => Object.entries(tokens.text).flatMap(([name, value]) => typeof value === "string" ? [`--text-${name}: ${value};`] : [
  `--text-${name}: ${value.size};`,
  ...value.leading === undefined ? [] : [`--text-${name}--line-height: ${value.leading};`],
  ...value.tracking === undefined ? [] : [`--text-${name}--letter-spacing: ${value.tracking};`],
])
const focus = (tokens: Tokens) => ({ width: "2px", offset: "2px", ...tokens.focus })
const safe = (tokens: Tokens) => ({
  top: "max(env(safe-area-inset-top, 0px), var(--native-inset-top, 0px))",
  bottom: "max(env(safe-area-inset-bottom, 0px), var(--native-inset-bottom, 0px))",
  left: "max(env(safe-area-inset-left, 0px), var(--native-inset-left, 0px))",
  right: "max(env(safe-area-inset-right, 0px), var(--native-inset-right, 0px))",
  ...tokens.safe,
})
const fixed = (tokens: Tokens, duration: string) => [
  ...vars("font-", tokens.font), ...vars("shadow-", tokens.shadow),
  ...vars(duration, tokens.motion.duration), ...vars("ease-", tokens.motion.ease),
]

/** Plain custom properties, usable without Tailwind. */
export const tokensCss = (rawTokens: Tokens) => { const tokens = designTokens(rawTokens); return (
  block(":root", [...scheme(tokens, "light"), `--radius: ${tokens.radius};`, ...fixed(tokens, "duration-"), ...vars("gradient-", tokens.gradient), ...vars("safe-", safe(tokens))]) +
  block(".light", scheme(tokens, "light")) +
  block(".dark", scheme(tokens, "dark")) +
  `@media (prefers-color-scheme: dark) {\n${block(":root:not(.light)", scheme(tokens, "dark"), "  ")}}\n`) }

/** The Tailwind v4 entry: utilities named after the tokens. */
export const themeCss = (rawTokens: Tokens) => { const tokens = designTokens(rawTokens); return (
  `@import "tailwindcss";\n@import "./tokens.css";\n` +
  // As tokens.css chooses the dark values: under `.dark`, or on a dark system outside `.light`.
  `@custom-variant dark {\n  &:is(.dark, .dark *) {\n    @slot;\n  }\n  @media (prefers-color-scheme: dark) {\n    &:not(:is(.light, .light *)) {\n      @slot;\n    }\n  }\n}\n` +
  block("@theme inline", [
    ...names(tokens).map((name) => `--color-${name}: var(--${name});`),
    ...vars("drop-shadow-", tokens.dropShadow),
    "--radius-sm: calc(var(--radius) - 4px);", "--radius-md: calc(var(--radius) - 2px);",
    "--radius-lg: var(--radius);", "--radius-xl: calc(var(--radius) + 4px);",
    ...Object.keys(safe(tokens)).map((side) => `--spacing-safe-${side}: var(--safe-${side});`),
  ]) +
  block("@theme", [
    ...fixed(tokens, "transition-duration-"), ...vars("breakpoint-", tokens.breakpoint),
    ...vars("radius-", tokens.rounded), ...sizes(tokens), ...vars("blur-", tokens.blur), ...vars("animate-", tokens.animate),
    ...vars("font-weight-", tokens.weight), ...vars("leading-", tokens.leading), ...vars("tracking-", tokens.tracking), ...vars("z-index-", tokens.z),
    ...tokens.focus?.width === undefined ? [] : [`--outline-width-focus: ${tokens.focus.width};`],
    ...tokens.focus?.offset === undefined ? [] : [`--outline-offset-focus: ${tokens.focus.offset};`],
    ...Object.entries(tokens.keyframes).map(([name, stops]) => `@keyframes ${name} { ${stops} }`),
  ]) +
  Object.keys(tokens.gradient).map((name) => block(`@utility bg-gradient-${name}`, [`background-image: var(--gradient-${name});`])).join("") +
  `@layer base {\n${block("*", ["border-color: var(--border);"], "  ")}${
    block("body", ["background: var(--background);", "color: var(--foreground);", "font-family: var(--font-sans);"], "  ")}${
    block(":focus-visible", [`outline: ${focus(tokens).width} solid var(--ring);`, `outline-offset: ${focus(tokens).offset};`], "  ")}}\n`) }

const [start, end] = ["<!-- tokens:start -->", "<!-- tokens:end -->"]
const cell = (value: string) => value.replace(/\r?\n|\r/g, " ").replaceAll("|", "\\|")
const table = (head: string[], rows: string[][]) =>
  [head, head.map(() => "---"), ...rows].map((row) => `| ${row.map(cell).join(" | ")} |`).join("\n")

/** `design.md` with its token table regenerated; prose outside the markers is kept. */
export function syncDoc(rawDoc: string, rawTokens: Tokens): string {
  const doc = rawDoc
  const tokens = designTokens(rawTokens)
  let from = -1
  let to = -1
  let offset = 0
  for (const line of doc.split("\n")) {
    if (from < 0 && designText(line) === start) from = offset
    else if (from >= 0 && to < 0 && designText(line) === end) to = offset
    offset += line.length + 1
  }
  if (from < 0 || to < from) throw new Error(`design.md needs ${start} and ${end}`)
  const { color, motion, ...rest } = tokens
  const flat = leaves({ ...rest, ...motion }).map(([path, value]) => [`\`${path}\``, String(value)])
  const tables = [
    table(["Color", "Light", "Dark"], Object.keys(color.light).map((name) => [`\`${name}\``, color.light[name]!, color.dark[name] ?? "—"])),
    table(["Token", "Value"], flat),
  ]
  return `${doc.slice(0, from)}${start}\n${tables.join("\n\n")}\n${doc.slice(to)}`
}

/** What `check` reports beyond the token shapes: contrast below AA and a stale design.md. */
export const check = (rawTokens: Tokens, doc: string) => { const tokens = designTokens(rawTokens); return [
  ...contrastIssues(tokens),
  ...(syncDoc(doc, tokens) === doc ? [] : ["design.md: the token table is stale; run the design CLI's `build`"]),
] }
