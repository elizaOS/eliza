import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { writeWhole } from "../run.ts"
import { check, syncDoc, themeCss, tokensCss } from "./generate.ts"
import { parseTokens } from "./tokens.ts"

const read = (file: string) => readFileSync(file, "utf8")

export function tokenText(value: string): string {
  return value.replace(/^[\s\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]+/gu, "")
}

export function sameTokenText(left: string, right: string): boolean {
  const plain = (value: string) => tokenText(value).replace(/\r\n?/g, "\n")
  return plain(left) === plain(right)
}

/** Writes `text` unless the file already holds it, and says whether it wrote. */
export function writeTextIfChanged(file: string, text: string): boolean {
  if (existsSync(file) && sameTokenText(read(file), text)) return false
  writeWhole(file, text)
  return true
}

export function tokenDirectory(directory: string): string {
  return directory.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim()
}

export function loadTokens(directory: string) {
  return parseTokens(JSON.parse(tokenText(read(join(tokenDirectory(directory), "tokens.json")))))
}

/** Brings the generated CSS and design.md up to date with the tokens, and returns the files it rewrote. */
export function buildTokenProject(rawDirectory: string, tokens = loadTokens(rawDirectory)): string[] {
  const directory = tokenDirectory(rawDirectory)
  const generated = join(directory, "generated")
  mkdirSync(generated, { recursive: true })
  const design = join(directory, "design.md")
  const outputs: [string, string][] = [
    [join(generated, "tokens.css"), tokensCss(tokens)],
    [join(generated, "theme.css"), themeCss(tokens)],
  ]
  if (existsSync(design)) outputs.push([design, syncDoc(read(design), tokens)])
  return outputs.filter(([file, text]) => writeTextIfChanged(file, text)).map(([file]) => file)
}

export function checkTokenProject(directory: string): string[] {
  return check(loadTokens(directory), read(join(tokenDirectory(directory), "design.md")))
}
