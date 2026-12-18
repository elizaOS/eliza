#!/usr/bin/env node
// Works on the current directory: ./tokens.json and ./design.md in, ./generated/{tokens,theme}.css out.
import { readFileSync } from "node:fs"
import { writeWhole } from "../run.ts"
import { buildTokenProject, checkTokenProject, loadTokens } from "./project.ts"
import { applyChanges } from "./tokens.ts"

// eslint-disable-next-line no-control-regex
export function designCmdText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function designCmdSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const designCmdValueIdFields = new Set(["command", "flag", "kind", "type", "source"])
const designCmdValueSourceFields = new Set([])
export function designCmdValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (designCmdValueIdFields.has(field)) return designCmdText(value)
    if (designCmdValueSourceFields.has(field)) return designCmdSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(designCmdValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = designCmdText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (designCmdValueIdFields.has(field) || designCmdValueSourceFields.has(field)) ? field : clean
      const cleaned = designCmdValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function designCmdName(value: unknown): string {
  return typeof value === "string" ? designCmdText(value) : ""
}

const read = (file: string) => readFileSync(file, "utf8")
const directory = process.cwd()
const [rawCommand, ...rest] = process.argv.slice(2)
const command = rawCommand === undefined ? undefined : designCmdText(rawCommand)
const file = rest.find((word) => !designCmdText(word).startsWith("--"))
if (import.meta.main) try {
  if (command === "build") buildTokenProject(directory)
  else if (command === "check") {
    const issues = checkTokenProject(directory)
    if (issues.length) throw new Error(issues.join("\n"))
  } else if (command === "apply" && file) {
    const { tokens, diff } = applyChanges(loadTokens(directory), designCmdValue(JSON.parse(read(file))))
    console.log(diff)
    if (rest.some((word) => designCmdText(word) === "--write")) {
      writeWhole("tokens.json", `${JSON.stringify(tokens, null, 2)}\n`)
      buildTokenProject(directory, tokens)
    } else console.log("Not written. Pass --write to apply.")
  } else throw new Error("usage: cli.ts build | check | apply <changes.json> [--write]")
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
