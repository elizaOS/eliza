import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { writeWhole } from "../run.ts"
import { check, syncDoc, themeCss, tokensCss } from "./generate.ts"
import { parseTokens } from "./tokens.ts"

const read = (file: string) => readFileSync(file, "utf8")

/** Writes `text` unless the file already holds it, and says whether it wrote. */
export function writeTextIfChanged(file: string, text: string): boolean {
  if (existsSync(file) && read(file) === text) return false
  writeWhole(file, text)
  return true
}

export function loadTokens(directory: string) {
  return parseTokens(JSON.parse(read(join(directory, "tokens.json"))))
}

/** Brings the generated CSS and design.md up to date with the tokens, and returns the files it rewrote. */
export function buildTokenProject(directory: string, tokens = loadTokens(directory)): string[] {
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
  const design = join(directory, "design.md")
  return existsSync(design) ? check(loadTokens(directory), read(design)) : []
}
