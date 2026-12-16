import { existsSync, globSync, readFileSync, realpathSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { basename, dirname, join, matchesGlob, posix, relative, resolve, sep } from "node:path"
import { CITED_SPEC_PATH, loadConfig, workspaceGlobs, workspaceMemberDirs } from "./config.ts"
import { designSystem } from "./design/eslint.ts"
import { parseTokens } from "./design/tokens.ts"
import { IN_REPO_WORKTREES, TOOL_IGNORE_DIRS } from "./skill-links.ts"
import {
  classifyVersionDrift,
  detectProjectVibestack,
  formatVersionDiagnostic,
  resolveLatestVersionSync,
  type ProjectVibestackInfo,
} from "./version-check.ts"

interface SourcePos {
  readonly line: number
  readonly column: number
}

interface SourceLoc {
  readonly start: SourcePos
  readonly end: SourcePos
}

interface EslintComment {
  readonly value: string
  readonly loc: SourceLoc
}

interface EslintParser {
  readonly meta?: { readonly name?: string; readonly version?: string }
  parseForESLint(text: string, options?: unknown): {
    readonly ast: { readonly comments?: readonly EslintComment[]; readonly [key: string]: unknown }
    readonly [key: string]: unknown
  }
}

/** Minimal structural shape of an ESLint flat-config entry. */
export interface FlatConfig {
  name?: string | undefined
  basePath?: string | undefined
  files?: (string | string[])[] | undefined
  ignores?: string[] | undefined
  language?: string | undefined
  linterOptions?: object | undefined
  languageOptions?: {
    parser?: object | undefined
    parserOptions?: object | undefined
  } | undefined
  plugins?: object | undefined
  settings?: object | undefined
  rules?: object | undefined
}

/** Options for {@link withWorkspaceBarrels}. */
export interface WorkspaceBarrelsOptions {
  /** Repository root containing `pnpm-workspace.yaml` (or `package.json#workspaces`), typically `import.meta.dirname`. */
  readonly root: string
  /** Existing non-barrel `exports` keys temporarily allowed per repo-relative manifest POSIX path. */
  readonly allowExports?: Readonly<Record<string, readonly string[]>>
  /** Existing non-barrel import specifiers temporarily allowed per repo-relative source file POSIX path. */
  readonly allowImports?: Readonly<Record<string, readonly string[]>>
}

type RelPath = string & { readonly __brand: "RelPath" }
type PackageName = string & { readonly __brand: "PackageName" }
type Subpath = string & { readonly __brand: "Subpath" }
type SubpathSpecifier = string & { readonly __brand: "SubpathSpecifier" }

type JsonNode =
  | { readonly kind: "object"; readonly properties: readonly JsonProperty[]; readonly loc: SourceLoc }
  | { readonly kind: "array"; readonly elements: readonly JsonNode[]; readonly loc: SourceLoc }
  | { readonly kind: "string"; readonly value: string; readonly loc: SourceLoc }
  | { readonly kind: "primitive"; readonly value: number | boolean | null; readonly loc: SourceLoc }

interface JsonProperty {
  readonly key: string
  readonly keyLoc: SourceLoc
  readonly value: JsonNode
}

type ExportsField =
  | { readonly kind: "absent" }
  | { readonly kind: "barrel"; readonly loc: SourceLoc }
  | { readonly kind: "subpath-map"; readonly loc: SourceLoc; readonly entries: readonly JsonProperty[] }
  | { readonly kind: "invalid"; readonly loc: SourceLoc }

type SubpathVerdict =
  | { readonly kind: "barrel" }
  | { readonly kind: "blocked" }
  | { readonly kind: "asset" }
  | { readonly kind: "forbidden"; readonly reason: "wildcard" | "code-subpath" | "non-asset-target"; readonly loc: SourceLoc }

interface WorkspaceGlobs {
  readonly include: readonly string[]
  readonly exclude: readonly string[]
}

interface WorkspacePackage {
  readonly name: PackageName
  readonly manifestPath: RelPath
  readonly allowedAssetSubpaths: ReadonlySet<Subpath>
}

interface WorkspaceIndex {
  readonly root: string
  readonly manifestFiles: readonly string[]
  readonly manifestIgnores: readonly string[]
  readonly packages: ReadonlyMap<PackageName, WorkspacePackage>
}

interface NormalizedRatchet {
  readonly exports: ReadonlyMap<RelPath, ReadonlySet<Subpath>>
  readonly imports: ReadonlyMap<RelPath, ReadonlySet<SubpathSpecifier>>
}

interface AstNode {
  readonly type: string
  readonly loc: SourceLoc
  readonly [key: string]: unknown
}

interface LintContext {
  readonly cwd: string
  readonly filename: string
  readonly sourceCode: { readonly parserServices?: { readonly manifest?: JsonNode } }
  report(problem: { readonly node?: AstNode; readonly loc?: SourceLoc; readonly message: string }): void
}

const ASSET_EXTENSIONS: readonly string[] = [
  ".css", ".scss", ".sass", ".less",
  ".json",
  ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".wasm",
]

const TYPE_DECL_EXTENSIONS: readonly string[] = [".d.ts", ".d.mts", ".d.cts"]

const DEFAULT_SCAN_EXCLUDES: readonly string[] = [
  "**/node_modules/**",
  "**/.git/**",
  ...TOOL_IGNORE_DIRS.map((dir) => `**/${dir}/**`),
  "**/storybook-static/**",
  "**/test/fixtures/**",
]

const GLOBAL_IGNORE_KEYS = new Set(["ignores", "name", "basePath"])
const guardedParsers = new WeakMap<EslintParser, EslintParser>()
const protectedParsers = new WeakSet<EslintParser>()

function toPosix(filePath: string): string {
  return filePath.split(sep).join("/")
}

const canonicalPathCache = new Map<string, string>()
const canonicalDirCache = new Map<string, string>()
function canonicalPath(targetPath: string): string {
  const abs = resolve(targetPath)
  const cached = canonicalPathCache.get(abs)
  if (cached !== undefined) return cached
  if (existsSync(abs)) {
    const real = realpathSync(abs)
    if (canonicalPathCache.size > 10_000) canonicalPathCache.clear()
    canonicalPathCache.set(abs, real)
    return real
  }
  let current = dirname(abs)
  const tail: string[] = [basename(abs)]
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return abs
    tail.unshift(basename(current))
    current = parent
  }
  let resolved = canonicalDirCache.get(current)
  if (resolved === undefined) {
    resolved = realpathSync(current)
    if (canonicalDirCache.size > 10_000) canonicalDirCache.clear()
    canonicalDirCache.set(current, resolved)
  }
  return join(resolved, ...tail)
}

function relativePosixPath(canonicalRoot: string, cwd: string, filename: string): RelPath | undefined {
  if (!filename || filename === "<input>" || filename === "<text>") return undefined
  const fileAbs = canonicalPath(resolve(cwd, filename))
  const rel = toPosix(posix.relative(toPosix(canonicalRoot), toPosix(fileAbs)))
  if (!rel || rel.startsWith("../") || rel === ".." || posix.isAbsolute(rel)) return undefined
  return rel as RelPath
}

function hasExtension(target: string, extensions: readonly string[]): boolean {
  const lower = target.toLowerCase()
  const slash = lower.lastIndexOf("/")
  const base = slash >= 0 ? lower.slice(slash + 1) : lower
  return extensions.some((ext) => base.length > ext.length && base.endsWith(ext))
}

function parseJsonDocument(text: string): { readonly root: JsonNode; readonly end: SourcePos } {
  const len = text.length
  let i = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0
  let line = 1
  let lineStart = 0

  const pos = (): SourcePos => ({ line, column: i - lineStart })
  const fail = (message: string, at: SourcePos = pos()): never => {
    throw Object.assign(new SyntaxError(message), { lineNumber: at.line, column: at.column + 1 })
  }

  const skipWs = (): void => {
    while (i < len) {
      const code = text.charCodeAt(i)
      if (code === 0x20 || code === 0x09) {
        i++
      } else if (code === 0x0a) {
        i++
        line++
        lineStart = i
      } else if (code === 0x0d) {
        i++
        if (text.charCodeAt(i) === 0x0a) i++
        line++
        lineStart = i
      } else {
        break
      }
    }
  }

  const parseString = (): { readonly kind: "string"; readonly value: string; readonly loc: SourceLoc } => {
    const start = pos()
    i++
    let value = ""
    let chunkStart = i
    while (i < len) {
      const code = text.charCodeAt(i)
      if (code === 0x22) {
        value += text.slice(chunkStart, i)
        i++
        return { kind: "string", value, loc: { start, end: pos() } }
      }
      if (code < 0x20) fail("Unescaped control character in JSON string")
      if (code === 0x5c) {
        value += text.slice(chunkStart, i)
        const escAt = pos()
        i++
        if (i >= len) fail("Unterminated escape sequence in JSON string", escAt)
        const esc = text[i++]
        if (esc === '"' || esc === "\\" || esc === "/") value += esc
        else if (esc === "b") value += "\b"
        else if (esc === "f") value += "\f"
        else if (esc === "n") value += "\n"
        else if (esc === "r") value += "\r"
        else if (esc === "t") value += "\t"
        else if (esc === "u") {
          const hex = text.slice(i, i + 4)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("Invalid Unicode escape in JSON string", escAt)
          value += String.fromCharCode(Number.parseInt(hex, 16))
          i += 4
        } else {
          fail(`Invalid escape sequence \\${esc} in JSON string`, escAt)
        }
        chunkStart = i
      } else {
        i++
      }
    }
    return fail("Unterminated JSON string", start)
  }

  const parseNumber = (): JsonNode => {
    const start = pos()
    const numStart = i
    if (text[i] === "-") i++
    if (text[i] === "0") {
      i++
      if (i < len && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x39) fail("Leading zero in JSON number", start)
    } else if (i < len && text.charCodeAt(i) >= 0x31 && text.charCodeAt(i) <= 0x39) {
      while (i < len && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x39) i++
    } else {
      fail("Invalid JSON number", start)
    }
    if (text[i] === ".") {
      i++
      const fracStart = i
      while (i < len && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x39) i++
      if (i === fracStart) fail("Expected digit after decimal point in JSON number", start)
    }
    if (text[i] === "e" || text[i] === "E") {
      i++
      if (text[i] === "+" || text[i] === "-") i++
      const expStart = i
      while (i < len && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x39) i++
      if (i === expStart) fail("Expected exponent digit in JSON number", start)
    }
    return { kind: "primitive", value: Number(text.slice(numStart, i)), loc: { start, end: pos() } }
  }

  const parseLiteral = (word: string, literalValue: boolean | null): JsonNode => {
    const start = pos()
    if (!text.startsWith(word, i)) fail(`Unexpected token in JSON`, start)
    i += word.length
    return { kind: "primitive", value: literalValue, loc: { start, end: pos() } }
  }

  const parseArray = (): JsonNode => {
    const start = pos()
    i++
    skipWs()
    const elements: JsonNode[] = []
    if (text[i] === "]") {
      i++
      return { kind: "array", elements, loc: { start, end: pos() } }
    }
    while (true) {
      elements.push(parseValue())
      skipWs()
      if (text[i] === ",") {
        i++
        skipWs()
        if (text[i] === "]") fail("Trailing comma in JSON array")
      } else if (text[i] === "]") {
        i++
        return { kind: "array", elements, loc: { start, end: pos() } }
      } else {
        fail("Expected ',' or ']' in JSON array")
      }
    }
  }

  const parseObject = (): JsonNode => {
    const start = pos()
    i++
    skipWs()
    const properties: JsonProperty[] = []
    if (text[i] === "}") {
      i++
      return { kind: "object", properties, loc: { start, end: pos() } }
    }
    while (true) {
      if (text[i] !== '"') fail("Expected double-quoted property name in JSON object")
      const keyNode = parseString()
      skipWs()
      if (text[i] !== ":") fail("Expected ':' after JSON property name")
      i++
      skipWs()
      const value = parseValue()
      properties.push({ key: keyNode.value, keyLoc: keyNode.loc, value })
      skipWs()
      if (text[i] === ",") {
        i++
        skipWs()
        if (text[i] === "}") fail("Trailing comma in JSON object")
      } else if (text[i] === "}") {
        i++
        return { kind: "object", properties, loc: { start, end: pos() } }
      } else {
        fail("Expected ',' or '}' in JSON object")
      }
    }
  }

  const parseValue = (): JsonNode => {
    if (i >= len) fail("Unexpected end of JSON input")
    const ch = text[i]
    if (ch === "{") return parseObject()
    if (ch === "[") return parseArray()
    if (ch === '"') return parseString()
    if (ch === "t") return parseLiteral("true", true)
    if (ch === "f") return parseLiteral("false", false)
    if (ch === "n") return parseLiteral("null", null)
    if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber()
    return fail(`Unexpected token ${JSON.stringify(ch)} in JSON`)
  }

  skipWs()
  const root = parseValue()
  skipWs()
  if (i < len) fail("Unexpected trailing token in JSON")
  return { root, end: pos() }
}

function parsePackageSpecifier(raw: string): { readonly pkg: PackageName; readonly subpath: Subpath | null } | null {
  const clean = raw.replace(/[?#].*$/, "")
  if (!clean || clean.startsWith(".") || clean.startsWith("/") || clean.startsWith("#") || /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(clean)) {
    return null
  }
  const parts = clean.split("/")
  if (clean.startsWith("@")) {
    if (parts.length < 2 || !parts[0] || !parts[1]) return null
    const pkg = `${parts[0]}/${parts[1]}` as PackageName
    if (parts.length === 2) return { pkg, subpath: null }
    return { pkg, subpath: `./${parts.slice(2).join("/")}` as Subpath }
  }
  const pkg = parts[0] as PackageName
  if (parts.length === 1) return { pkg, subpath: null }
  return { pkg, subpath: `./${parts.slice(1).join("/")}` as Subpath }
}

function normalizeRelPath(raw: string, label: string): RelPath {
  if (!raw || raw.includes("\\") || raw.startsWith("./") || raw.startsWith("/") || raw === "." || raw.split("/").includes("..")) {
    throw new Error(`withWorkspaceBarrels: ${label} key ${JSON.stringify(raw)} must be a normalized repo-relative POSIX path.`)
  }
  return raw as RelPath
}

export function rootWritten(value: string): boolean {
  return value.replace(/(?:\p{Cc}|\p{Cf}|\p{Cs}|\p{Co}|\p{Cn}|\p{M}|\p{Default_Ignorable_Code_Point}|[\u11a7\u11ff\u{16fe4}]|[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u180f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\ufffc\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}])/gu, "").trim().length > 0;
}

function parseOptions(options: WorkspaceBarrelsOptions): { readonly root: string; readonly ratchet: NormalizedRatchet } {
  if (!options || typeof options.root !== "string" || !rootWritten(options.root)) {
    throw new Error("withWorkspaceBarrels: options.root must be a non-empty workspace root path.")
  }
  const root = canonicalPath(options.root)

  const exportsMap = new Map<RelPath, ReadonlySet<Subpath>>()
  for (const [rawKey, rawList] of Object.entries(options.allowExports ?? {})) {
    const key = normalizeRelPath(rawKey, "allowExports")
    if (!key.endsWith("/package.json")) {
      throw new Error(`withWorkspaceBarrels: allowExports key ${JSON.stringify(rawKey)} must end with "/package.json".`)
    }
    if (!Array.isArray(rawList) || rawList.length === 0) {
      throw new Error(`withWorkspaceBarrels: allowExports[${JSON.stringify(rawKey)}] must be a non-empty array.`)
    }
    const entries = new Set<Subpath>()
    for (const item of rawList) {
      if (typeof item !== "string" || item === "." || !item.startsWith("./")) {
        throw new Error(`withWorkspaceBarrels: allowExports[${JSON.stringify(rawKey)}] entry ${JSON.stringify(item)} must start with "./" and never be ".".`)
      }
      entries.add(item as Subpath)
    }
    exportsMap.set(key, entries)
  }

  const importsMap = new Map<RelPath, ReadonlySet<SubpathSpecifier>>()
  for (const [rawKey, rawList] of Object.entries(options.allowImports ?? {})) {
    const key = normalizeRelPath(rawKey, "allowImports")
    if (!Array.isArray(rawList) || rawList.length === 0) {
      throw new Error(`withWorkspaceBarrels: allowImports[${JSON.stringify(rawKey)}] must be a non-empty array.`)
    }
    const entries = new Set<SubpathSpecifier>()
    for (const item of rawList) {
      const parsed = typeof item === "string" ? parsePackageSpecifier(item) : null
      if (!parsed || parsed.subpath === null) {
        throw new Error(`withWorkspaceBarrels: allowImports[${JSON.stringify(rawKey)}] entry ${JSON.stringify(item)} must be a package subpath specifier like "@scope/pkg/subpath".`)
      }
      entries.add(item.replace(/[?#].*$/, "") as SubpathSpecifier)
    }
    importsMap.set(key, entries)
  }

  return { root, ratchet: { exports: exportsMap, imports: importsMap } }
}

function parseWorkspaceGlobs(root: string): WorkspaceGlobs {
  return workspaceGlobs(root)
}

function classifyExportsField(node: JsonNode | undefined): ExportsField {
  if (!node) return { kind: "absent" }
  if (node.kind === "string" || node.kind === "array") return { kind: "barrel", loc: node.loc }
  if (node.kind !== "object") return { kind: "invalid", loc: node.loc }
  if (node.properties.length === 0) return { kind: "subpath-map", loc: node.loc, entries: [] }
  const dotCount = node.properties.filter((p) => p.key.startsWith(".")).length
  if (dotCount === 0) return { kind: "barrel", loc: node.loc }
  if (dotCount !== node.properties.length) return { kind: "invalid", loc: node.loc }
  return { kind: "subpath-map", loc: node.loc, entries: node.properties }
}

interface TargetLeaves {
  readonly valid: boolean
  readonly runtimeTargets: readonly string[]
  readonly typeTargets: readonly string[]
  readonly hasNull: boolean
}

function collectCompositeLeaves(items: readonly { readonly value: JsonNode; readonly types: boolean }[]): TargetLeaves {
  if (items.length === 0) return { valid: false, runtimeTargets: [], typeTargets: [], hasNull: false }
  const runtimeTargets: string[] = []
  const typeTargets: string[] = []
  let valid = true
  let hasNull = false
  for (const item of items) {
    const sub = collectTargetLeaves(item.value, item.types)
    if (!sub.valid) valid = false
    runtimeTargets.push(...sub.runtimeTargets)
    typeTargets.push(...sub.typeTargets)
    if (sub.hasNull) hasNull = true
  }
  return { valid, runtimeTargets, typeTargets, hasNull }
}

function collectTargetLeaves(node: JsonNode, underTypes: boolean): TargetLeaves {
  if (node.kind === "string") {
    return underTypes
      ? { valid: true, runtimeTargets: [], typeTargets: [node.value], hasNull: false }
      : { valid: true, runtimeTargets: [node.value], typeTargets: [], hasNull: false }
  }
  if (node.kind === "primitive" && node.value === null) {
    return { valid: true, runtimeTargets: [], typeTargets: [], hasNull: true }
  }
  if (node.kind === "array") {
    return collectCompositeLeaves(node.elements.map((value) => ({ value, types: underTypes })))
  }
  if (node.kind === "object") {
    return collectCompositeLeaves(node.properties.map((prop) => ({ value: prop.value, types: underTypes || prop.key === "types" })))
  }
  return { valid: false, runtimeTargets: [], typeTargets: [], hasNull: false }
}

function classifySubpathEntry(prop: JsonProperty): SubpathVerdict {
  if (prop.key === ".") return { kind: "barrel" }
  const leaves = collectTargetLeaves(prop.value, false)
  if (leaves.valid && leaves.hasNull && leaves.runtimeTargets.length === 0 && leaves.typeTargets.length === 0) {
    return { kind: "blocked" }
  }
  if (prop.key.includes("*")) {
    return { kind: "forbidden", reason: "wildcard", loc: prop.keyLoc }
  }
  if (!hasExtension(prop.key, ASSET_EXTENSIONS)) {
    return { kind: "forbidden", reason: "code-subpath", loc: prop.keyLoc }
  }
  if (!leaves.valid || leaves.runtimeTargets.length === 0) {
    return { kind: "forbidden", reason: "non-asset-target", loc: prop.value.loc }
  }
  const runtimeOk = leaves.runtimeTargets.every((target) => hasExtension(target, ASSET_EXTENSIONS))
  const typesOk = leaves.typeTargets.every((target) => hasExtension(target, ASSET_EXTENSIONS) || hasExtension(target, TYPE_DECL_EXTENSIONS))
  if (!runtimeOk || !typesOk) {
    return { kind: "forbidden", reason: "non-asset-target", loc: prop.value.loc }
  }
  return { kind: "asset" }
}

function isVendoredToolchain(rootNode: JsonNode): boolean {
  if (rootNode.kind !== "object") return false
  let name: string | undefined
  let hasSpecBin = false
  for (const prop of rootNode.properties) {
    if (prop.key === "name" && prop.value.kind === "string") name = prop.value.value
    if (prop.key === "bin" && prop.value.kind === "object") {
      hasSpecBin = prop.value.properties.some((b) => b.key === "spec")
    }
  }
  return name === "vibestack" && hasSpecBin
}

function discoverWorkspace(root: string): WorkspaceIndex {
  const globs = parseWorkspaceGlobs(root)
  const manifestFiles = globs.include.map((pat) => `${pat}/package.json`)
  const manifestIgnores = ["package.json", ...globs.exclude.flatMap((pat) => [`${pat}/package.json`, `${pat}/**/package.json`])]
  const packages = new Map<PackageName, WorkspacePackage>()

  if (manifestFiles.length === 0) {
    return { root, manifestFiles, manifestIgnores, packages }
  }

  const found = globSync(manifestFiles, {
    cwd: root,
    exclude: [...DEFAULT_SCAN_EXCLUDES, ...manifestIgnores],
  }).map(toPosix).sort()

  for (const rel of found) {
    if (rel === "package.json") continue
    const dirRel = rel.slice(0, -"/package.json".length)
    if (globs.exclude.some((pat) => matchesGlob(dirRel, pat))) continue

    let doc: { readonly root: JsonNode }
    try {
      doc = parseJsonDocument(readFileSync(join(root, rel), "utf8"))
    } catch {
      continue
    }
    if (doc.root.kind !== "object") continue
    if (isVendoredToolchain(doc.root)) {
      manifestIgnores.push(rel)
      continue
    }

    let pkgName: PackageName | undefined
    let exportsNode: JsonNode | undefined
    for (const prop of doc.root.properties) {
      if (prop.key === "name" && prop.value.kind === "string" && prop.value.value) {
        pkgName = prop.value.value as PackageName
      } else if (prop.key === "exports") {
        exportsNode = prop.value
      }
    }
    if (!pkgName) continue

    const allowedAssets = new Set<Subpath>()
    const classified = classifyExportsField(exportsNode)
    if (classified.kind === "subpath-map") {
      for (const entry of classified.entries) {
        if (classifySubpathEntry(entry).kind === "asset") {
          allowedAssets.add(entry.key as Subpath)
        }
      }
    }
    packages.set(pkgName, {
      name: pkgName,
      manifestPath: rel as RelPath,
      allowedAssetSubpaths: allowedAssets,
    })
  }

  return { root, manifestFiles, manifestIgnores, packages }
}

function extractStaticString(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined
  const ast = node as AstNode
  if (ast.type === "Literal" && typeof ast.value === "string") return ast.value
  if (ast.type === "TemplateLiteral") {
    const expressions = ast.expressions as readonly unknown[] | undefined
    const quasis = ast.quasis as readonly { readonly value?: { readonly cooked?: string; readonly raw?: string } }[] | undefined
    if (expressions?.length === 0 && quasis?.length === 1) {
      return quasis[0].value?.cooked ?? quasis[0].value?.raw
    }
  }
  return undefined
}

function extractDynamicPrefix(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined
  const ast = node as AstNode
  if (ast.type === "TemplateLiteral") {
    const quasis = ast.quasis as readonly { readonly value?: { readonly cooked?: string; readonly raw?: string } }[] | undefined
    if (quasis && quasis.length > 0) return quasis[0].value?.cooked ?? quasis[0].value?.raw
  }
  if (ast.type === "BinaryExpression" && ast.operator === "+") {
    return extractStaticString(ast.left) ?? extractDynamicPrefix(ast.left)
  }
  return undefined
}

function memberPropName(node: AstNode): string | undefined {
  if (!node.computed) {
    const prop = node.property as AstNode | undefined
    return prop?.type === "Identifier" ? (prop.name as string) : undefined
  }
  return extractStaticString(node.property)
}

function isModuleCall(node: AstNode): boolean {
  if (node.optional) return false
  const callee = node.callee as AstNode | undefined
  if (!callee) return false
  if (callee.type === "Identifier" && callee.name === "require") return true
  if (callee.type !== "MemberExpression" || callee.optional) return false
  if (memberPropName(callee) !== "resolve") return false
  const obj = callee.object as AstNode | undefined
  if (!obj) return false
  if (obj.type === "Identifier" && obj.name === "require") return true
  if (obj.type === "MetaProperty") {
    const meta = obj.meta as { readonly name?: string } | undefined
    const prop = obj.property as { readonly name?: string } | undefined
    return meta?.name === "import" && prop?.name === "meta"
  }
  return false
}

function checkManifestExports(rootNode: JsonNode, allowed: ReadonlySet<Subpath> | undefined): { readonly loc: SourceLoc; readonly message: string }[] {
  const issues: { readonly loc: SourceLoc; readonly message: string }[] = []
  if (rootNode.kind !== "object") return issues

  const exportNodes: JsonNode[] = []
  let hasMainOrModule = false
  for (const prop of rootNode.properties) {
    if (prop.key === "exports") exportNodes.push(prop.value)
    else if (prop.key === "publishConfig" && prop.value.kind === "object") {
      for (const pubProp of prop.value.properties) {
        if (pubProp.key === "exports") exportNodes.push(pubProp.value)
      }
    } else if ((prop.key === "main" || prop.key === "module") && prop.value.kind === "string" && prop.value.value.trim().length > 0) {
      hasMainOrModule = true
    }
  }

  const usedAllowed = new Set<Subpath>()

  for (const exportNode of exportNodes) {
    const classified = classifyExportsField(exportNode)
    if (classified.kind === "invalid") {
      issues.push({ loc: classified.loc, message: 'Package "exports" must be a root entry string/conditions or a subpath map keyed from ".".' })
      continue
    }
    if (classified.kind !== "subpath-map") continue
    if (classified.entries.length === 0) {
      issues.push({ loc: classified.loc, message: 'Empty "exports" object: expose a root barrel "." or omit "exports".' })
      continue
    }

    let hasRootBarrel = false
    let hasAnyCodeSubpath = false
    for (const entry of classified.entries) {
      const verdict = classifySubpathEntry(entry)
      if (verdict.kind === "barrel") {
        hasRootBarrel = true
      } else if (verdict.kind === "forbidden") {
        hasAnyCodeSubpath = true
        if (allowed?.has(entry.key as Subpath)) {
          usedAllowed.add(entry.key as Subpath)
        } else {
          const hint = verdict.reason === "non-asset-target"
            ? `Non-barrel export "${entry.key}" points to a non-asset target; static asset exports must target an asset extension.`
            : verdict.reason === "wildcard"
              ? `Disallowed wildcard export "${entry.key}": export code only from the root barrel "." instead of wildcard subpaths.`
              : `Disallowed non-barrel export "${entry.key}": export code only from the root barrel "." (only explicit static assets like .css/.json may use subpaths).`
          issues.push({ loc: verdict.loc, message: hint })
        }
      }
    }

    if (!hasRootBarrel && !hasAnyCodeSubpath && hasMainOrModule) {
      issues.push({ loc: classified.loc, message: 'Package defines "main"/"module" alongside asset-only "exports" without a "." barrel export.' })
    }
  }

  for (const entry of allowed ?? []) {
    if (!usedAllowed.has(entry)) {
      issues.push({ loc: rootNode.loc, message: `Stale allowExports entry "${entry}" is no longer exported; remove it so the ratchet tightens.` })
    }
  }

  return issues
}

function createExportsRule(canonicalRoot: string, ratchet: ReadonlyMap<RelPath, ReadonlySet<Subpath>>) {
  return {
    meta: { type: "problem" as const, schema: [] },
    create(context: LintContext) {
      return {
        Program() {
          const manifest = context.sourceCode.parserServices?.manifest
          if (!manifest) return
          const rel = ratchet.size > 0 ? relativePosixPath(canonicalRoot, context.cwd, context.filename) : undefined
          const allowed = rel ? ratchet.get(rel) : undefined
          for (const problem of checkManifestExports(manifest, allowed)) {
            context.report({ loc: problem.loc, message: problem.message })
          }
        },
      }
    },
  }
}

function createNoSubpathImportsRule(index: WorkspaceIndex, ratchet: ReadonlyMap<RelPath, ReadonlySet<SubpathSpecifier>>) {
  return {
    meta: { type: "problem" as const, schema: [] },
    create(context: LintContext) {
      const rel = ratchet.size > 0 ? relativePosixPath(index.root, context.cwd, context.filename) : undefined
      const allowed = rel ? ratchet.get(rel) : undefined
      const usedAllowed = new Set<SubpathSpecifier>()

      const checkStatic = (node: AstNode, rawSpecifier: string): void => {
        const parsed = parsePackageSpecifier(rawSpecifier)
        if (!parsed || parsed.subpath === null) return
        const pkg = index.packages.get(parsed.pkg)
        if (!pkg) return
        if (pkg.allowedAssetSubpaths.has(parsed.subpath)) return

        const canonical = rawSpecifier.replace(/[?#].*$/, "") as SubpathSpecifier
        if (allowed?.has(canonical)) {
          usedAllowed.add(canonical)
          return
        }
        if (hasExtension(parsed.subpath, ASSET_EXTENSIONS)) {
          context.report({ node, message: `Import "${rawSpecifier}" is not a declared static asset export of "${parsed.pkg}".` })
          return
        }
        context.report({ node, message: `Import "${parsed.pkg}" from its root barrel instead of subpath "${rawSpecifier}".` })
      }

      const checkArgument = (argNode: unknown): void => {
        const staticSpec = extractStaticString(argNode)
        if (staticSpec !== undefined) {
          checkStatic(argNode as AstNode, staticSpec)
          return
        }
        const prefix = extractDynamicPrefix(argNode)
        if (!prefix) return
        const parsed = parsePackageSpecifier(`${prefix}x`)
        if (!parsed || parsed.subpath === null) return
        if (!prefix.startsWith(`${parsed.pkg}/`)) return
        if (index.packages.has(parsed.pkg)) {
          context.report({ node: argNode as AstNode, message: `Import "${parsed.pkg}" from its root barrel instead of a dynamic subpath "${prefix}...".` })
        }
      }

      const checkSource = (source: unknown): void => {
        const spec = extractStaticString(source)
        if (spec !== undefined) checkStatic(source as AstNode, spec)
      }

      return {
        ImportDeclaration: (node: AstNode) => checkSource(node.source),
        ExportNamedDeclaration: (node: AstNode) => { if (node.source) checkSource(node.source) },
        ExportAllDeclaration: (node: AstNode) => checkSource(node.source),
        ImportExpression: (node: AstNode) => checkArgument(node.source),
        CallExpression: (node: AstNode) => {
          const args = node.arguments as readonly unknown[] | undefined
          if (args && args.length > 0 && isModuleCall(node)) checkArgument(args[0])
        },
        TSExternalModuleReference: (node: AstNode) => checkSource(node.expression),
        TSImportType: (node: AstNode) => {
          const arg = node.argument as { readonly literal?: unknown } | undefined
          checkSource(node.source ?? arg?.literal ?? node.argument)
        },
        "Program:exit": (node: AstNode) => {
          for (const entry of allowed ?? []) {
            if (!usedAllowed.has(entry)) {
              context.report({ node, message: `Stale allowImports entry "${entry}" is no longer imported here; remove it so the ratchet tightens.` })
            }
          }
        },
      }
    },
  }
}

function createManifestParser(): EslintParser {
  const parser: EslintParser = {
    meta: { name: "vibestack/manifest-json", version: "1.0.0" },
    parseForESLint(text: string) {
      const { root, end } = parseJsonDocument(text)
      const loc: SourceLoc = { start: { line: 1, column: 0 }, end }
      return {
        ast: {
          type: "Program",
          body: [],
          sourceType: "module",
          range: [0, text.length],
          loc,
          tokens: [],
          comments: [],
        },
        services: {
          manifest: root,
          esTreeNodeToTSNodeMap: new WeakMap(),
          tsNodeToESTreeNodeMap: new WeakMap(),
        },
        scopeManager: null,
        visitorKeys: { Program: [] },
      }
    },
  }
  protectedParsers.add(parser)
  return parser
}

function findForbiddenInlineDisable(comments: readonly EslintComment[]): EslintComment | undefined {
  for (const comment of comments) {
    const trimmed = comment.value.trim()
    const disableMatch = /^eslint-disable(?:-next-line|-line)?(?:\s+([\s\S]*))?$/.exec(trimmed)
    if (disableMatch) {
      const rest = (disableMatch[1] ?? "").replace(/(?:^|\s+)--(?:[\s\S]*)$/, "").trim()
      if (!rest) return comment
      const rules = rest.split(/[\s,]+/).filter(Boolean)
      if (rules.length === 0 || rules.some((rule) => rule.startsWith("barrel/"))) return comment
      continue
    }
    if (/^eslint\s+[\s\S]*$/i.test(trimmed) && /(?:^|[\s,{])["']?barrel\//.test(trimmed)) {
      return comment
    }
  }
  return undefined
}

function assertNoForbiddenInlineDisable(comments: readonly EslintComment[] | undefined): void {
  const forbidden = findForbiddenInlineDisable(comments ?? [])
  if (forbidden) {
    throw Object.assign(
      new SyntaxError("Inline eslint-disable cannot suppress barrel/* or omit rule names."),
      { lineNumber: forbidden.loc.start.line, column: forbidden.loc.start.column + 1 },
    )
  }
}

function guardBarrelDisable(parser: EslintParser): EslintParser {
  if (protectedParsers.has(parser)) return parser
  const existing = guardedParsers.get(parser)
  if (existing) return existing

  const wrapped: EslintParser = {
    meta: {
      name: `${parser.meta?.name ?? "parser"} with barrel/inline`,
      version: parser.meta?.version ?? "1.0.0",
    },
    parseForESLint(text: string, options?: unknown) {
      const parsed = parser.parseForESLint(text, options)
      assertNoForbiddenInlineDisable(parsed.ast.comments)
      return parsed
    },
  }
  guardedParsers.set(parser, wrapped)
  protectedParsers.add(wrapped)
  return wrapped
}

function isGlobalIgnore(entry: FlatConfig): boolean {
  return Array.isArray(entry.ignores) && Object.keys(entry).every((key) => GLOBAL_IGNORE_KEYS.has(key))
}

function targetsPackageJson(files: unknown): boolean {
  if (typeof files === "string") return files.includes("package.json")
  if (Array.isArray(files)) return files.some((item) => targetsPackageJson(item))
  return false
}

function isEslintParser(value: unknown): value is EslintParser {
  return typeof value === "object" && value !== null && "parseForESLint" in value && typeof value.parseForESLint === "function"
}

function createDefaultJsGuardedParser(root: string): EslintParser | undefined {
  let espree: {
    readonly version?: string
    parse(text: string, options?: Record<string, unknown>): { readonly comments?: readonly EslintComment[]; readonly [key: string]: unknown }
  } | undefined
  for (const anchor of [join(root, "package.json"), import.meta.url]) {
    try {
      const eslintPkg = createRequire(anchor).resolve("eslint/package.json")
      espree = createRequire(eslintPkg)("espree") as typeof espree
      break
    } catch {
      continue
    }
  }
  if (!espree) return undefined
  const parser: EslintParser = {
    meta: { name: "espree with barrel/inline", version: espree.version ?? "1.0.0" },
    parseForESLint(text: string, options?: unknown) {
      const opts = options && typeof options === "object" ? options as Record<string, unknown> : {}
      const ast = espree.parse(text, {
        ...opts,
        ecmaVersion: opts.ecmaVersion ?? "latest",
        sourceType: opts.sourceType ?? "module",
        loc: true,
        range: true,
        comment: true,
        tokens: true,
      })
      assertNoForbiddenInlineDisable(ast.comments)
      return { ast }
    },
  }
  protectedParsers.add(parser)
  return parser
}

export function withWorkspaceBarrels<T extends FlatConfig = FlatConfig>(
  config: readonly T[],
  options: WorkspaceBarrelsOptions,
): T[] {
  const { root, ratchet } = parseOptions(options)
  const workspace = discoverWorkspace(root)
  const manifestParser = createManifestParser()
  const barrelPlugin = {
    rules: {
      exports: createExportsRule(workspace.root, ratchet.exports),
      "no-subpath-imports": createNoSubpathImportsRule(workspace, ratchet.imports),
    },
  }

  const transformed: T[] = config.map((entry) => {
    if (isGlobalIgnore(entry)) return entry
    const next: FlatConfig = { ...entry }
    if (!entry.language && !targetsPackageJson(entry.files)) {
      const prevIgnores = entry.ignores ?? []
      if (!prevIgnores.includes("**/package.json")) {
        next.ignores = [...prevIgnores, "**/package.json"]
      }
    }
    const parser = entry.languageOptions?.parser
    if (isEslintParser(parser)) {
      next.languageOptions = {
        ...entry.languageOptions,
        parser: guardBarrelDisable(parser),
      }
    }
    return next as T
  })

  const defaultJsParser = createDefaultJsGuardedParser(root)
  if (defaultJsParser) {
    const firstNonIgnore = transformed.findIndex((entry) => !isGlobalIgnore(entry))
    const defaultGuard = {
      name: "vibestack/barrel-default-js-guard",
      files: ["**/*.{js,mjs,cjs,jsx}"],
      ignores: ["**/package.json"],
      languageOptions: { parser: defaultJsParser },
    } satisfies FlatConfig
    if (firstNonIgnore < 0) transformed.push(defaultGuard as unknown as T)
    else transformed.splice(firstNonIgnore, 0, defaultGuard as unknown as T)
  }

  const importsEntry = {
    name: "vibestack/barrel-imports",
    files: ["**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx,vibe,vibex}"],
    plugins: { barrel: barrelPlugin },
    rules: { "barrel/no-subpath-imports": "error" },
  } satisfies FlatConfig
  transformed.push(importsEntry as unknown as T)

  if (workspace.manifestFiles.length > 0) {
    const exportsEntry = {
      name: "vibestack/barrel-exports",
      files: [...workspace.manifestFiles],
      ignores: [...workspace.manifestIgnores],
      languageOptions: {
        parser: manifestParser,
        parserOptions: { projectService: false, project: false, program: null },
      },
      plugins: { barrel: barrelPlugin },
      rules: { "barrel/exports": "error" },
    } satisfies FlatConfig
    transformed.push(exportsEntry as unknown as T)
  }

  return transformed
}

export interface VibestackEslintPlugins {
  js?: unknown
  tseslint?: unknown
  vibelang?: unknown
  react?: unknown
  reactHooks?: unknown
  refresh?: unknown
  boundaries?: unknown
  tailwind?: unknown
}

export interface VibestackVersionCheckOptions {
  readonly major?: "notice" | "warn" | "off"
  readonly zeroVerMajor?: boolean
  readonly allowMajor?: number
  readonly cacheFile?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface VibestackConfigOptions {
  root: string
  plugins: VibestackEslintPlugins
  design?: string
  tsx?: string[]
  own?: string[]
  untyped?: string[]
  ignores?: string[]
  uiPackage?: string
  commented?: Record<string, number>
  scheduled?: Record<string, number>
  allowExports?: Record<string, readonly string[]>
  allowImports?: Record<string, readonly string[]>
  versionCheck?: boolean | VibestackVersionCheckOptions
  extra?: readonly FlatConfig[]
}

const DEFAULT_IGNORES = [
  ...TOOL_IGNORE_DIRS.filter((dir) => dir !== "gen").map((dir) => `**/${dir}/`),
  "**/generated/",
  "**/storybook-static/",
  "**/test/fixtures/",
  ".claude/",
  `${IN_REPO_WORKTREES.muse}/`,
  ".lemmascript/",
  "_apalache-out/",
]

const STACK_REF = 'AGENTS.md, "The stack"'
const WRITING_REF = 'AGENTS.md, "Writing code"'
const TESTS_REF = 'AGENTS.md, "Tests"'
/** A variable that holds a credential: its name ends in SECRET, PASSWORD or PRIVATE_KEY (STRIPE_SECRET_KEY, DB_PASSWORD), not PASSWORD_MIN_LENGTH. */
const SECRET_NAME = /(?:^|_)(?:SECRET|PASSWORD|PRIVATE_KEY)(?:_KEY)?$/
const BANNED_PACKAGES = ["redux", "react-redux", "zustand", "mobx", "jotai", "recoil", "valtio", "xstate", "vue", "svelte", "preact", "solid-js", "lit", "jest", "mocha", "ava"]
const BANNED_SCOPES = ["reduxjs", "angular", "xstate", "vue", "sveltejs", "preact", "jest", "pulumi"]
export const STACK_IMPORT_PATTERNS = [
  { regex: `^(?:@(?:${BANNED_SCOPES.join("|")})/|(?:${BANNED_PACKAGES.join("|")})(?:[/-]|$))`, message: `Not part of the stack: ${STACK_REF}.` },
  { regex: "^@cloudflare/vite-plugin$", message: `Not part of the stack: deploy and run Workers locally with Alchemy (${STACK_REF}).` },
]

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const citedReFor = (specDir: string) => {
  const citation = `${escapeRegex(specDir)}\\/${CITED_SPEC_PATH}, "(?:[^"]|"(?=[^\\s"';),\`])[^"]*")+"`
  return new RegExp(String.raw`^\s*${citation}(?:; ${citation})*\s*$`)
}
const SUPPRESSIBLE_RE = String.raw`(?!code\/|barrel\/|machine\/|vibestack\/|no-console\b)[\w@/-]+`
const SUPPRESSION_RE = new RegExp(String.raw`^ eslint-disable(?:-next-line|-line)? ${SUPPRESSIBLE_RE}(?:, ${SUPPRESSIBLE_RE})* -- \S`)
const ALLOWED_INLINE_CONFIGS = [SUPPRESSION_RE, /^ eslint-enable\b/]
const THROWS_TYPE_RE = String.raw`[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*`
const THROWS_DIRECTIVE_RE = new RegExp(String.raw`^\*(?:[\s*]*@throws \{[ \t]*${THROWS_TYPE_RE}(?:[ \t]*\|[ \t]*${THROWS_TYPE_RE})*[ \t]*\})+[\s*]*$`)
const directivesFor = (specDir: string): Record<string, RegExp[]> => {
  const cited = citedReFor(specDir)
  return {
    Line: [cited, SUPPRESSION_RE, /^@ (?:backend|requires|ensures|invariant|decreases|assert|pure|type|ghost)(?: |$)/, /^\/ <reference /, /^ @vitest-environment [\w-]+$/],
    Block: [cited, ...ALLOWED_INLINE_CONFIGS, /^\*(?:[\s*]*@(?:model|design) \S+)+[\s*]*$/, THROWS_DIRECTIVE_RE],
    Shebang: [/^/],
  }
}
const ANY_INLINE_CONFIG_RE = /^\s*(?:eslint(?:-[a-z]+)*|exported|globals?)(?:\s|$)/i

function createGuardedParser(parser: EslintParser): EslintParser {
  const wrapped: EslintParser = {
    meta: { name: `${parser.meta?.name ?? "parser"} with code/inline`, version: parser.meta?.version ?? "1.0.0" },
    parseForESLint(text: string, options?: unknown) {
      const parsed = parser.parseForESLint(text, options)
      const loose = (parsed.ast.comments ?? []).find((comment) =>
        ANY_INLINE_CONFIG_RE.test(comment.value) && !ALLOWED_INLINE_CONFIGS.some((form) => form.test(comment.value)))
      if (loose) {
        throw Object.assign(
          new SyntaxError(`Inline config here is only "eslint-disable[-next-line|-line] <rule>, … -- <reason>", never for code/*, barrel/*, machine/*, vibestack/* or no-console, and "eslint-enable" (${WRITING_REF}).`),
          { lineNumber: loose.loc.start.line, column: loose.loc.start.column + 1 },
        )
      }
      return parsed
    },
  }
  protectedParsers.add(wrapped)
  return wrapped
}

/** What the SQL check knows of a file: whether an expression is a number, whether a type checker said so, whether a value is fixed by the code or quoted by a driver, and what a `const` holds. */
type SqlFile = { numeric: (v: any) => boolean; typed: boolean; fixed: (v: any) => boolean; quoted: (v: any) => boolean; resolve: (v: any) => any }
/** An expression with a type assertion taken off: `x as T`, `x satisfies T`, `x!`. */
const unwrapped = (n: any): any => /^TS(?:As|Satisfies|NonNull)Expression$/.test(n?.type ?? "") ? unwrapped(n.expression) : n
/** The one definition of the name an identifier reads, if it has exactly one. */
const definitionOf = (n: any, sourceCode: any): any => {
  const defs = variableOf(sourceCode, n)?.defs
  return defs?.length === 1 ? defs[0] : undefined
}
/** Methods that change the array they are called on. */
const MUTATES = /^(?:push|unshift|splice|fill|copyWithin|reverse|sort|pop|shift)$/
/** Whether a read of a name changes what it holds: an element or property assigned, updated or deleted, or a method that changes an array. */
const mutates = (ref: any): boolean => {
  const member = ref.identifier.parent
  if (member?.type !== "MemberExpression" || member.object !== ref.identifier) return false
  const up = member.parent
  return (up?.type === "AssignmentExpression" && up.left === member) || up?.type === "UpdateExpression" || (up?.type === "UnaryExpression" && up.operator === "delete")
    || (up?.type === "CallExpression" && up.callee === member && !member.computed && MUTATES.test(member.property?.name ?? ""))
}
/** What a `const` named by an identifier holds, followed through other such names, unless the code changes it after; any other expression is itself. */
const constValue = (n: any, sourceCode: any, depth = 0): any => {
  const variable = n?.type === "Identifier" && depth < 4 ? variableOf(sourceCode, n) : undefined
  const def = variable?.defs.length === 1 ? variable.defs[0] : undefined
  return def?.type === "Variable" && def.parent?.kind === "const" && def.node.id?.type === "Identifier" && def.node.init && !variable.references.some(mutates) ? constValue(unwrapped(def.node.init), sourceCode, depth + 1) : n
}
/** A type written for a name: its own annotation, or, for a name taken out of an annotated object pattern, `{ limit }: { limit: number }`, that property's. */
const annotationOf = (name: any, sourceCode: any): any => {
  if (name?.typeAnnotation) return name.typeAnnotation.typeAnnotation
  const property = name?.parent?.type === "AssignmentPattern" && name.parent.left === name ? name.parent.parent : name?.parent
  const pattern = property?.type === "Property" && !property.computed ? property.parent : undefined
  return pattern?.type === "ObjectPattern" ? memberAnnotation(pattern.typeAnnotation?.typeAnnotation, property.key?.name ?? property.key?.value, sourceCode) : undefined
}
/** The type a type gives a property: a member of an object type, or of a type alias or interface the file declares where the reference can see it, in a module or namespace too, its merged declarations together. */
const memberAnnotation = (type: any, key: string | undefined, sourceCode: any, depth = 0): any => {
  if (!type || key === undefined || depth > 4) return undefined
  if (type.type === "TSTypeReference" && type.typeName?.type === "Identifier") {
    const scoped = (variableOf(sourceCode, type.typeName)?.defs ?? []).map((def: any) => def.node)
    const declared = (scoped.length ? scoped : sourceCode.ast.body.map((s: any) => s.type === "ExportNamedDeclaration" ? s.declaration : s).filter((s: any) => s?.id?.name === type.typeName.name))
      .filter((s: any) => /^TS(?:TypeAlias|Interface)Declaration$/.test(s?.type ?? ""))
    const alias = declared.find((s: any) => s.type === "TSTypeAliasDeclaration")
    return alias ? memberAnnotation(alias.typeAnnotation, key, sourceCode, depth + 1)
      : declared.length ? memberAnnotation({ type: "TSTypeLiteral", members: declared.flatMap((s: any) => s.body.body) }, key, sourceCode, depth + 1) : undefined
  }
  const member = type.type === "TSTypeLiteral" ? type.members.find((m: any) => m.type === "TSPropertySignature" && !m.computed && (m.key?.name ?? m.key?.value) === key) : undefined
  return member?.typeAnnotation?.typeAnnotation
}
/** The type written for what an expression reads: a name's annotation, or a property of an annotated object, `opts.limit`. */
const writtenType = (n: any, sourceCode: any, depth = 0): any => {
  if (depth > 4) return undefined
  if (n?.type === "Identifier") {
    const def = definitionOf(n, sourceCode)
    return def?.type === "Variable" || def?.type === "Parameter" ? annotationOf(def.name, sourceCode) : undefined
  }
  return n?.type === "MemberExpression" && !n.computed ? memberAnnotation(writtenType(unwrapped(n.object), sourceCode, depth + 1), n.property?.name, sourceCode) : undefined
}
/** A type annotation of a number: `number`, `bigint`, a number literal, or a union of these with null or undefined. */
const numberType = (type: any): boolean => /^TS(?:Number|BigInt)Keyword$/.test(type?.type ?? "")
  || (type?.type === "TSLiteralType" && typeof type.literal?.value === "number")
  || (type?.type === "TSUnionType" && type.types.some(numberType) && type.types.every((t: any) => numberType(t) || /^TS(?:Null|Undefined)Keyword$/.test(t.type)))
/** Whether an expression is a number by how it is written, for a file without a type checker: a number literal, arithmetic, `.length`, `Number(…)`, `Math.…(…)`, `Date.now()`, `.push(…)`, a fallback between numbers, `opts.limit ?? 50`, a name or property annotated `number`, or a `const` holding one of these. */
const numberBySyntax = (v: any, sourceCode: any, depth = 0): boolean => {
  const n = unwrapped(v)
  if (depth > 4 || !n) return false
  if (n.type === "Literal") return typeof n.value === "number" || typeof n.value === "bigint"
  if (n.type === "UnaryExpression") return /^[-+~]$/.test(n.operator)
  if (n.type === "UpdateExpression") return true
  if (n.type === "BinaryExpression") return n.operator !== "+" ? /^(?:[-*/%&|^]|\*\*|<<|>>>?)$/.test(n.operator) : numberBySyntax(n.left, sourceCode, depth + 1) && numberBySyntax(n.right, sourceCode, depth + 1)
  if (n.type === "ChainExpression") return numberBySyntax(n.expression, sourceCode, depth + 1)
  if (n.type === "LogicalExpression") return numberBySyntax(n.right, sourceCode, depth + 1) && (n.operator === "&&" || numberBySyntax(n.left, sourceCode, depth + 1))
  if (n.type === "MemberExpression") return (!n.computed && n.property?.name === "length") || numberType(writtenType(n, sourceCode))
  if (n.type === "CallExpression") {
    const callee = n.callee
    return (callee?.type === "Identifier" && /^(?:Number|parseInt|parseFloat)$/.test(callee.name))
      || (callee?.type === "MemberExpression" && !callee.computed && ((callee.object?.type === "Identifier" && (callee.object.name === "Math" || (callee.object.name === "Date" && callee.property?.name === "now"))) || callee.property?.name === "push"))
  }
  if (n.type !== "Identifier") return false
  const def = definitionOf(n, sourceCode)
  if (def?.type !== "Variable" && def?.type !== "Parameter") return false
  return numberType(annotationOf(def.name, sourceCode))
    || (def.type === "Variable" && def.parent?.kind === "const" && def.node.id?.type === "Identifier" && numberBySyntax(def.node.init, sourceCode, depth + 1))
}
/** Calls that quote a value for SQL: a driver's escape, escapeLiteral or escapeId. */
const QUOTES = /^(?:escape|escapeLiteral|escapeIdentifier|escapeId|quoteLiteral|quoteIdent(?:ifier)?)$/
/** Names of a SQL driver, client, pool or connection: `conn`, `client`, `mysql`, `SqlString`, `pgClient`. */
const DRIVER = /^(?:db|tx|trx|sql|pg|mysql|mysql2|knex|client|pool|conn|connection|database|sequelize|sqlstring|SqlString)$|(?:Db|DB|Sql|SQL|Client|Pool|Conn|Connection|Database)$/
/** A value a driver quotes for SQL, `conn.escape(id)` or `client.escapeLiteral(id)`; an `escape` of anything else, such as an HTML or URL escape, quotes nothing. */
const driverQuoted = (v: any): boolean => {
  const callee = v?.type === "CallExpression" ? v.callee : undefined
  const receiver = callee?.type === "MemberExpression" && !callee.computed && QUOTES.test(callee.property?.name ?? "") ? callee.object : undefined
  return DRIVER.test(receiver?.type === "Identifier" ? receiver.name : receiver?.type === "MemberExpression" && !receiver.computed ? receiver.property?.name ?? "" : "")
}
const moduleCache = new Map<string, { file: string; text: string } | undefined>()
/** The file and text of the module a relative import names, tried as written and with the extensions a project's sources take. */
const importedModule = (from: string, source: string): { file: string; text: string } | undefined => {
  const base = resolve(dirname(from), source)
  if (moduleCache.has(base)) return moduleCache.get(base)
  let found: { file: string; text: string } | undefined
  for (const candidate of [base, ...[".vibe", ".ts", ".vibex", ".tsx", ".mts", ".js", ".mjs"].map((ext) => base + ext), ...["index.vibe", "index.ts"].map((name) => join(base, name))]) {
    try { if (statSync(candidate).isFile()) { found = { file: candidate, text: readFileSync(candidate, "utf8") }; break } } catch { continue }
  }
  if (moduleCache.size > 1000) moduleCache.clear()
  moduleCache.set(base, found)
  return found
}
/** A key a JSON.stringify replacer may keep that names a secret, where no types say which keys hold one. */
const SECRET_KEY = /secret|token|password|passwd|credential|api_?key|private/i
/**
 * Whether a name is imported from a module of the project's own that exports it as a `const` given a string with nothing
 * spliced in, which a file linted without types cannot see: `T` of `import { T } from "./x.vibe"`, or `X.T` of `import * as X`.
 */
const importedLiteral = (v: any, context: any): boolean => {
  const named = v?.type === "Identifier" ? definitionOf(v, context.sourceCode) : undefined
  const space = v?.type === "MemberExpression" && v.object?.type === "Identifier" ? definitionOf(v.object, context.sourceCode) : undefined
  const property = v?.computed ? (typeof v.property?.value === "string" ? v.property.value : undefined) : v?.property?.name
  const [def, name] = named?.type === "ImportBinding" && named.node?.type === "ImportSpecifier" ? [named, named.node.imported?.name ?? named.node.imported?.value]
    : space?.type === "ImportBinding" && space.node?.type === "ImportNamespaceSpecifier" ? [space, property] : [undefined, undefined]
  const source = def?.parent?.source?.value
  if (typeof source !== "string" || !/^\.\.?\//.test(source) || typeof name !== "string" || !/^[\w$]+$/.test(name)) return false
  return exportsLiteral(importedModule(context.filename, source), name, 0)
}
/** Whether a module exports a name as a `const` given a plain string, itself or through `export { X as name } from` and `export * from` of a module of the project's own. */
const exportsLiteral = (module: { file: string; text: string } | undefined, name: string, depth: number): boolean => {
  if (!module || depth > 3) return false
  const escaped = name.replaceAll("$", "\\$")
  if (new RegExp(`^export\\s+const\\s+${escaped}\\s*(?::\\s*string\\s*)?=\\s*(?:"(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'|\`[^\`$\\\\]*\`)(?:\\s+as\\s+const)?\\s*;?\\s*$`, "m").test(module.text)) return true
  for (const [, list = "", source = ""] of module.text.matchAll(/^export\s*\{([^}]*)\}\s*from\s*["'](\.\.?\/[^"']+)["']/gm)) {
    const original = list.split(",").map((entry) => /^\s*(type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(entry)).find((entry) => entry && !entry[1] && (entry[3] ?? entry[2]) === name)?.[2]
    if (original) return exportsLiteral(importedModule(module.file, source), original, depth + 1)
  }
  if (new RegExp(`^export\\b[^\\n]*\\b${escaped}\\b`, "m").test(module.text)) return false
  return [...module.text.matchAll(/^export\s*\*\s*from\s*["'](\.\.?\/[^"']+)["']/gm)].some(([, source = ""]) => exportsLiteral(importedModule(module.file, source), name, depth + 1))
}
/** The modules of SQL drivers that export their quoting functions by name: `import { escapeLiteral } from "pg"`. */
const DRIVER_MODULE = /^(?:pg|postgres|mysql|mysql2(?:\/promise)?|sqlstring|pg-format)$/
/** A value quoted by a quoting function imported from a driver's module under any local name; an `escape` from anywhere else quotes nothing. */
const importQuoted = (v: any, sourceCode: any): boolean => {
  const callee = unwrapped(v?.type === "CallExpression" ? v.callee : undefined)
  const def = callee?.type === "Identifier" ? definitionOf(callee, sourceCode) : undefined
  return def?.type === "ImportBinding" && def.node?.type === "ImportSpecifier" && DRIVER_MODULE.test(def.parent?.source?.value ?? "")
    && QUOTES.test(def.node.imported?.name ?? def.node.imported?.value ?? "")
}
/** What the SQL check knows of the file a rule is linting. */
const sqlFile = (context: any): SqlFile => {
  const sourceCode = context.sourceCode
  const services = sourceCode.parserServices
  const checker = services?.program?.getTypeChecker()
  const map = services?.esTreeNodeToTSNodeMap
  const typeOf = (v: any) => checker && map?.has(v) ? checker.getTypeAtLocation(map.get(v)) : undefined
  const scalars = checker ? [checker.getNumberType(), checker.getBigIntType(), checker.getBooleanType()] : []
  const file: SqlFile = {
    typed: Boolean(checker && map),
    resolve: (v) => constValue(v, sourceCode),
    quoted: (v) => driverQuoted(v) || importQuoted(v, sourceCode),
    numeric: (v) => {
      const type = typeOf(v)
      return type ? checker.isTypeAssignableTo(type, checker.getNumberType()) && !checker.isTypeAssignableTo(checker.getStringType(), type) : numberBySyntax(v, sourceCode)
    },
    fixed: (v) => {
      if (v?.type === "Literal") return v.regex === undefined
      if (v?.type === "TemplateLiteral" && v.expressions.length === 0) return true
      const type = typeOf(v)
      if (type && !checker.isTypeAssignableTo(checker.getStringType(), type)
        && (type.isUnion() ? type.types : [type]).every((member: any) => member.isStringLiteral() || scalars.some((scalar: any) => checker.isTypeAssignableTo(member, scalar)))) return true
      if (v?.type === "ConditionalExpression") return file.fixed(v.consequent) && file.fixed(v.alternate)
      if (v?.type === "LogicalExpression") return file.fixed(v.right) && (v.operator === "&&" || file.fixed(v.left))
      if ((!type || (type.flags & checker.getAnyType().flags)) && importedLiteral(v, context)) return true
      return !type && numberBySyntax(v, sourceCode)
    },
  }
  return file
}
/** Whether an expression is a number: one made from the item's index, `i` or `i + 1`, or one the type checker calls a number, `offset + i`. */
const fromIndex = (v: any, index: string | undefined, file: SqlFile): boolean => (v?.type === "Literal" && typeof v.value === "number")
  || (v?.type === "Identifier" && index !== undefined && v.name === index)
  || (v?.type === "BinaryExpression" && /^[-+*]$/.test(v.operator) && fromIndex(v.left, index, file) && fromIndex(v.right, index, file))
  || file.numeric(v)
/** A Postgres cast after a placeholder: `::uuid`, `::text[]`. */
const CAST = /^::[A-Za-z_]\w*(?:\[\])?$/
/** A `?` with, on one side at most, the comma that parts it from the next: `"?"`, `", ?"`, `"?, "`. */
const LONE = /^(?:\s*,\s*\?|\?(?:\s*,\s*)?)$/
/** A numbered placeholder's template: `` `?${i + 1}` `` or `` `$${i + 1}` ``, optionally cast, `` `$${i + 1}::uuid` ``, with the comma that parts it from the next before or after it, `` `, $${i + 3}` ``. */
const numbered = (v: any, index: string | undefined, file: SqlFile): boolean => {
  const first = v.quasis[0]?.value.cooked ?? "", last = v.quasis.at(-1)?.value.cooked ?? ""
  if (v.expressions.length === 0) return LONE.test(first)
  const lead = /^(\s*,\s*)?[?$]$/.exec(first), tail = /^(?:::[A-Za-z_]\w*(?:\[\])?)?(\s*,\s*)?$/.exec(last)
  return Boolean(lead && tail && !(lead[1] && tail[1])) && v.quasis.slice(1, -1).every((quasi: any) => quasi.value.cooked === "") && v.expressions.every((e: any) => fromIndex(e, index, file))
}
/** A placeholder: `"?"`, or one numbered, `` `?${i + 1}` ``, `"?" + (i + 1)`, `` `$${i + 1}` `` or `"$" + (i + 1)`, optionally cast, `` `$${i + 1}::uuid` ``; a list item may carry the comma that parts it from the next, `` `, $${i + 3}` ``. */
const question = (v: any, index: string | undefined, file: SqlFile): boolean => (v?.type === "Literal" && typeof v.value === "string" && LONE.test(v.value))
  || (v?.type === "TemplateLiteral" && numbered(v, index, file))
  || (v?.type === "BinaryExpression" && v.operator === "+" && (question(v.left, index, file) || (v.left?.type === "Literal" && v.left.value === "$")) && fromIndex(v.right, index, file))
  || (v?.type === "BinaryExpression" && v.operator === "+" && question(v.left, index, file) && typeof v.right?.value === "string" && CAST.test(v.right.value))
/** What a function returns: its body, or the argument of its one return statement. */
const returned = (made: any): any => !/^(?:Arrow)?Function(?:Expression)?$/.test(made?.type ?? "") || made.body === undefined ? undefined
  : made.body.type !== "BlockStatement" ? made.body
  : made.body.body.length === 1 && made.body.body[0].type === "ReturnStatement" ? made.body.body[0].argument : undefined
/** A function that makes a placeholder for each item, numbered, if at all, from its second parameter, the index: a number to the type checker, or, without one, a parameter not annotated as anything else. */
const makesQuestion = (made: any, file: SqlFile) => {
  const param = made?.params?.[1]
  const counts = param?.type === "Identifier" && (file.typed ? file.numeric(param) : /^(?:TSNumberKeyword)?$/.test(param.typeAnnotation?.typeAnnotation?.type ?? ""))
  return question(returned(made), counts ? param.name : undefined, file)
}
/** A separator that adds no SQL of its own: none, a string, or a template with no values. */
const literalSeparator = (n: any) => n === undefined || (n.type === "Literal" && typeof n.value === "string") || (n.type === "TemplateLiteral" && n.expressions.length === 0)
/** A string of `?` placeholders and commas that repeats into a list: `"?,"` or `", ?"`. */
const REPEATED = /^(?:\?\s*,\s*)+$|^(?:\s*,\s*\?)+$/
/** The method a call makes on an object, `slice` in `marks.slice(1)`. */
const methodOf = (n: any): string | undefined => n?.type === "CallExpression" && n.callee?.type === "MemberExpression" && !n.callee.computed ? n.callee.property?.name : undefined
/** A list of `?` placeholders: joined by a literal separator, `ids.map(() => "?").join(",")`, `Array.from({ length }, () => "?")`, `Array(n).fill("?")` or `["?", "?"]`; repeated, `"?,".repeat(n).slice(0, -1)`; or a `const` that holds one. */
const placeholders = (v: any, file: SqlFile): boolean => {
  const n = file.resolve(v)
  const method = methodOf(n)
  if (method !== undefined && /^(?:slice|substring|substr)$/.test(method)) return placeholders(n.callee.object, file)
  if (method === "repeat") {
    const unit = file.resolve(n.callee.object)
    return unit?.type === "Literal" && typeof unit.value === "string" && REPEATED.test(unit.value)
  }
  if (method !== "join" || n.arguments.length > 1 || !literalSeparator(file.resolve(n.arguments[0]))) return false
  const list = file.resolve(n.callee.object)
  if (list?.type === "ArrayExpression") return list.elements.length > 0 && list.elements.every((element: any) => question(element, undefined, file))
  if (list?.type !== "CallExpression") return false
  const [first, second] = list.arguments ?? []
  const made = methodOf(list)
  if (made === "fill") return question(first, undefined, file)
  if (made === "from" && list.callee.object?.name === "Array") return makesQuestion(second, file)
  return made === "map" && makesQuestion(first, file)
}
/** An expression that starts a placeholder, `"?"`, `` `$${…}` `` or `"?" + …`, whatever numbers it. */
const placeholderLike = (v: any): boolean => (v?.type === "Literal" && (v.value === "?" || v.value === "$"))
  || (v?.type === "TemplateLiteral" && /^(?:\s*,\s*)?[?$]$/.test(v.quasis[0]?.value.cooked ?? ""))
  || (v?.type === "BinaryExpression" && v.operator === "+" && placeholderLike(v.left))
/** What to change in a joined list of placeholders that does not count as one: its separator, or what numbers them. */
const listFault = (v: any, file: SqlFile): string | undefined => {
  const n = file.resolve(v)
  if (methodOf(n) !== "join") return undefined
  const list = file.resolve(n.callee.object)
  const made = methodOf(list)
  const items = list?.type === "ArrayExpression" ? list.elements
    : made === "fill" ? [list.arguments[0]] : made === "from" ? [returned(list.arguments[1])] : made === "map" ? [returned(list.arguments[0])] : []
  if (!items.length || !items.every(placeholderLike)) return undefined
  if (n.arguments.length > 1 || !literalSeparator(file.resolve(n.arguments[0]))) return "join the placeholders with a literal separator, such as \",\""
  return file.typed ? "number the placeholders from the index or a number" : "number the placeholders from the index, a number literal or a name annotated as a number"
}
/** Stands for a value spliced into SQL text, so a real `?` reads apart from one. */
const SPLICED = "\uE000"
/** The text of a template or a `+` chain with its values standing as SPLICED, and each value with the SQL written before it; a `const` it names counts for what it holds. */
const sqlParts = (node: any, file: SqlFile): { sql: string; parts: { sql: string; value: any }[] } | undefined => {
  if (node?.type !== "TemplateLiteral" && (node?.type !== "BinaryExpression" || node.operator !== "+")) return undefined
  const parts: { sql: string; value: any }[] = []
  let sql = ""
  const walk = (n: any, depth: number): void => {
    const held = depth < 4 ? file.resolve(n) : n
    if (held !== n && (held?.type === "TemplateLiteral" || (held?.type === "Literal" && typeof held.value === "string") || (held?.type === "BinaryExpression" && held.operator === "+"))) walk(held, depth + 1)
    else if (n?.type === "BinaryExpression" && n.operator === "+" && !file.numeric(n)) { walk(n.left, depth); walk(n.right, depth) }
    else if (n?.type === "TemplateLiteral") n.quasis.forEach((quasi: any, i: number) => { sql += quasi.value.cooked ?? ""; if (i < n.expressions.length) walk(n.expressions[i], depth) })
    else if (n?.type === "Literal" && typeof n.value === "string") sql += n.value
    else { parts.push({ sql, value: n }); sql += SPLICED }
  }
  walk(node, 0)
  return { sql, parts }
}
/** Where an interpolated value lands as data: in quotes, after a comparison, LIKE, ILIKE, SIMILAR TO, a regular expression match, GLOB, MATCH, REGEXP, IS, BETWEEN, LIMIT, OFFSET or FETCH FIRST, or in an IN (…) or VALUES (…) list. A table or column name lands elsewhere. */
const VALUE_POSITION = /(?:['%]|[=<>~]|~\*|\bI?LIKE|\bSIMILAR\s+TO|\bGLOB|\bMATCH|\bREGEXP|\bIS(?:\s+NOT)?(?:\s+DISTINCT\s+FROM)?|\bBETWEEN|\bBETWEEN\b(?:(?!\bAND\b)[\s\S])*\bAND|\bLIMIT|\bOFFSET|\bFETCH\s+(?:FIRST|NEXT)|\bLIMIT\s+(?:\uE000|\?\d*|\$\d+|\d+|[:@]\w+)\s*,|\bIN\s*\(|\bVALUES\s*\()\s*$/i
/** Words that open parentheses of names, not data: a window, a subquery, a CTE, a view, an index or a table's columns. */
const NAMES_BEFORE = /^(?:OVER|USING|AS|KEY|UNIQUE|TABLE|INTO|EXISTS|ON|REFERENCES|VIEW|INDEX|SELECT|FROM|JOIN|BY|WITH|SET|WHERE|AND|OR)$/i
/** Functions whose later arguments are data: a JSON path, a needle, a substring's bounds or a replacement. */
const DATA_ARGS = /^(?:json_(?:extract|set|insert|replace|remove|each|tree)|instr|substr|substring|replace)$/i
/** A bound placeholder, `?`, `?1`, `$1`, `:name` or `@name`, followed by a comma. */
const BOUND = /(?:^|[(,\s])(?:\?\d*|\$\d+|[:@][A-Za-z_]\w*)\s*,/
/** Whether the parentheses that open after `before` hold data: VALUES (…), IN (…), another row, or a row or call in a value position. */
const valueParen = (before: string): boolean => {
  if (/(?:\bVALUES|\bIN|\)\s*,)\s*$/i.test(before) || VALUE_POSITION.test(before)) return true
  const call = /([A-Za-z_]\w*)\s*$/.exec(before)
  if (call && NAMES_BEFORE.test(call[1]!)) return false
  const outer = call ? before.slice(0, call.index) : before
  return VALUE_POSITION.test(outer) || (/\(\s*$/.test(outer) && valueParen(outer.replace(/\(\s*$/, ""))) || inValueList(outer)
}
/** Text with what sits in nested parentheses taken out. */
const flat = (sql: string): string => {
  let out = sql
  for (let inner = out.replace(/\([^()]*\)/g, ""); inner !== out; inner = out.replace(/\([^()]*\)/g, "")) out = inner
  return out
}
/** Whether a value after a comma is data: a later argument of a function that takes data there, a row that already binds a placeholder, or inside parentheses that hold data, not a select, order or column list. */
const inValueList = (sql: string): boolean => {
  if (!/,\s*$/.test(sql)) return false
  for (let i = sql.length - 1, depth = 0; i >= 0; i--) {
    if (sql[i] === ")") depth++
    else if (sql[i] === "(" && depth-- === 0) {
      const head = sql.slice(0, i)
      if (/^\s*SELECT\b/i.test(sql.slice(i + 1))) return false
      if (DATA_ARGS.test(/([A-Za-z_]\w*)\s*$/.exec(head)?.[1] ?? "")) return true
      if (/(?:^|[(,]|\b(?:WHERE|AND|OR|NOT|WHEN|THEN|ELSE|HAVING))\s*$/i.test(head) && BOUND.test(flat(sql.slice(i + 1)))) return true
      return valueParen(head)
    }
  }
  return false
}
/** The quote a string or quoted name is open in at the end of SQL text, and where it opened; comments are skipped. */
const openQuote = (sql: string): { quote: string; at: number } | undefined => {
  let quote = ""
  let at = -1
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]
    if (quote) {
      if (c === quote) quote = ""
    } else if (c === "'" || c === "\"") {
      quote = c
      at = i
    } else if (sql.startsWith("--", i) || sql.startsWith("/*", i)) {
      const end = sql.indexOf(c === "-" ? "\n" : "*/", i + 2)
      if (end < 0) return undefined
      i = end + (c === "-" ? 0 : 1)
    }
  }
  return quote ? { quote, at } : undefined
}
/** Text written onto a value with no space, `user:` in `= user:${id}`, which makes one token with it. */
const GLUED = /[\w.:-]+$/
/** Whether a value lands as data, after the SQL written before it: anywhere in a quoted string; a value right after another, or after the `?` or `$` of a placeholder its type checker cannot number, lands where that one does, one written onto other text where that text does, and one in `"…"` where the quotes do. */
const dataAt = (before: string, file: SqlFile): boolean => {
  const open = openQuote(before)
  if (open?.quote === "'") return true
  const head = open ? before.slice(0, open.at) : before
  const sql = head.replace(file.typed ? /(?:\uE000|[?$])+$/ : /\uE000+$/, "").replace(GLUED, "").replace(file.typed ? /(?:\uE000|[?$])+$/ : /\uE000+$/, "")
  return VALUE_POSITION.test(sql) || inValueList(sql) || (/\(\s*$/.test(sql) && valueParen(sql.replace(/\(\s*$/, "")))
}
/** Whitespace and comments at the start of SQL text. */
const LEADING = /^(?:\s+|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/
/** SQL text that starts a statement, after any BEGIN; a keyword and what must follow it, so neither a URL's `with=`, a sentence that starts "Delete" nor a CSS selector, `select option`, reads as one. */
const STATEMENT = /^\(?\s*(?:(?:BEGIN|START\s+TRANSACTION)\b[^;]*;\s*)?(?:SELECT(?=[\s*"(])(?=[\s\S]*\bFROM\b|[^;]*\w\s*\()|WITH\s+(?:RECURSIVE\s+)?\w+\s*(?:\(|AS\b)|INSERT\s+(?:OR\s+\w+\s+)?INTO[\s"`[]|REPLACE\s+INTO[\s"`[]|UPSERT\s|MERGE\s+INTO\s|UPDATE\s[^;]*?\bSET\s*(?:\(|[\w.$"`[\]\uE000]+\s*=)|DELETE\s+FROM[\s"`[]|VALUES\s*\(|PRAGMA\s|EXPLAIN\s|SET\s+(?:(?:LOCAL|SESSION|GLOBAL|PERSIST)\s+)?(?:TIME\s+ZONE\s|ROLE\s|SESSION\s+AUTHORIZATION\s|NAMES\s|SCHEMA\s|@{0,2}[\w.]+\s*(?::=|=|TO\s))|CALL\s+[\w.$"\uE000]+\s*\(|COPY\s+(?:\(|[\w.$"\uE000]+(?:\s*\([^)]*\))?\s+(?:FROM|TO)\s)|ATTACH\s+(?:DATABASE\s|['"\uE000?$:@])|DETACH\s+(?:DATABASE\s+)?["\w\uE000]|(?:CREATE|ALTER|DROP)\s+(?:OR\s+REPLACE\s+|TEMP(?:ORARY)?\s+|UNIQUE\s+|VIRTUAL\s+)*(?:TABLE|VIEW|INDEX|ROLE|USER|TRIGGER|FUNCTION|PROCEDURE|SCHEMA|DATABASE|EXTENSION|TYPE|SEQUENCE|POLICY|DOMAIN|MATERIALIZED)\s|(?:GRANT|REVOKE)\s|TRUNCATE\s|COMMENT\s+ON\s|NOTIFY\s|DO\s+\$)/i
/** Methods that run SQL text when it starts a statement: a driver's query, run, all, get, unsafe or raw. */
const RUNS_SQL = /^(?:exec|execute|query|run|all|get|one|many|any|none|oneOrNone|manyOrNone|unsafe|raw|\$queryRawUnsafe|\$executeRawUnsafe)$/
/** Whether SQL text starts a statement, its first keyword written in one case: `SELECT` or `select`, not the `Select` of a sentence. */
const startsStatement = (sql: string): boolean => {
  const text = sql.replace(LEADING, "")
  const word = /^\(?\s*([A-Za-z]+)/.exec(text)?.[1] ?? ""
  return (word === word.toUpperCase() || word === word.toLowerCase()) && STATEMENT.test(text)
}
/** Whether a value spliced after the SQL written before it is safe there: fixed by the code, or quoted by a driver where it adds the quotes itself. */
const safeAt = (before: string, value: any, file: SqlFile): boolean => file.fixed(value) || (file.quoted(value) && !openQuote(before))
/** Statements that take no bindings, so a value cannot be passed as one. */
const UNBOUND = /^(?:ALTER|CREATE|DROP|GRANT|REVOKE|COMMENT|DO|NOTIFY|TRUNCATE|COPY)\b/i
/** What to write instead of a value spliced into SQL, after the SQL written before it. */
const sqlAdvice = (before: string, value: any, file: SqlFile): string => {
  const said = "SQL built by interpolation runs what the value says"
  const list = listFault(value, file)
  if (list) return `${said}: ${list}.`
  const statement = before.slice(before.lastIndexOf(";") + 1).replace(LEADING, "").replace(/^\(\s*/, "")
  if (/^SET\s+(?:\w+\s+)?@/i.test(statement)) return `${said}: MySQL's SET takes ? bindings, so write SET @name = ? and pass the value as a binding.`
  if (/^SET\b/i.test(statement)) return `${said}: in Postgres SET takes no bindings, so run select set_config('name', $1, true) with the value as a binding (false in place of true for a session setting); in MySQL write SET name = ? and pass the value as a binding.`
  if (/^PRAGMA\b/i.test(statement)) return `${said}, and PRAGMA takes no bindings: splice a number or a value from a fixed list of literals, or read it as a table-valued function, select * from pragma_table_info(?), which takes one.`
  if (UNBOUND.test(statement)) return `${said}, and this statement takes no bindings: quote the value with the driver's escapeLiteral, or format('%L', $1) in Postgres, and splice what that returns in place of the quotes.`
  return `${said}: write placeholders (? or $1) and pass the values as bindings.`
}
/** Reports, for a call that runs SQL text, the first value spliced into it where it lands as data: `prepare`, `exec` on a database, or a driver's query, run or unsafe given text that starts a statement. */
const sqlCheck = (context: any) => {
  const file = sqlFile(context)
  const reported = new WeakSet<object>()
  return (node: any, first: any) => {
    const callee = node.callee
    const method = callee.property?.name
    const receiver = callee.object?.type === "Identifier" ? callee.object.name : callee.object?.property?.name
    const parsed = sqlParts(file.resolve(first), file)
    if (!parsed || !(method === "prepare" || (method === "exec" && /sql|db|database/i.test(receiver ?? "")) || (RUNS_SQL.test(method ?? "") && startsStatement(parsed.sql)))) return
    const injected = parsed.parts.find(({ sql, value }) => !safeAt(sql, value, file) && dataAt(sql, file) && !placeholders(value, file))
    if (!injected || reported.has(injected.value)) return
    reported.add(injected.value)
    context.report({ node: injected.value, message: sqlAdvice(injected.sql, injected.value, file) })
  }
}
/** Calls that run a callback and throw away what it returns: an event listener, a timer, `forEach`. */
const DISCARDS_RESULT = /^(?:addEventListener|forEach|setTimeout|setInterval|requestAnimationFrame|queueMicrotask|on|once)$/
const FUNCTION = /^(?:Arrow)?Function(?:Expression|Declaration)$/
/** Wrappers that change an expression's type, or skip it when nullish, but pass its value on. */
const SEE_THROUGH = /^(?:ChainExpression|TSNonNullExpression|TSAsExpression|TSSatisfiesExpression|TSTypeAssertion)$/
/** Hooks that hand back the function they are given. */
const KEEPS_CALLBACK = /^(?:useCallback|useEvent|useEffectEvent)$/
/** An expression without the type-only wrappers around it. */
const unwrap = (node: any): any => SEE_THROUGH.test(node?.type ?? "") ? unwrap(node.expression) : node
/** The name a call is made by: `f` in `f()` and `x.f()`. */
const calleeName = (callee: any): string => (callee?.type === "MemberExpression" ? (callee.computed ? undefined : callee.property?.name) : callee?.name) ?? ""
/** Whether `up` calls method `names` on `e`: `e.then(…)` for /^then$/. */
const callsOn = (up: any, e: any, names: RegExp): boolean => up?.type === "MemberExpression" && up.object === e && !up.computed && names.test(up.property?.name ?? "")
  && up.parent?.type === "CallExpression" && up.parent.callee === up
/** A window property or a bare global, `top` or `window.top` for /^top$/; type-only wrappers are seen through. */
const named = (node: any, names: RegExp): boolean => {
  const at = unwrap(node)
  const object = unwrap(at?.object)
  return at?.type === "Identifier" ? names.test(at.name)
    : at?.type === "MemberExpression" && !at.computed && object?.type === "Identifier" && /^(?:window|globalThis|self)$/.test(object.name) && names.test(at.property?.name)
}
/** The variable a name refers to where it stands, or undefined for a global that no file declares. */
const variableAt = (sourceCode: any, id: any): any => {
  for (let scope = sourceCode.getScope(id); scope; scope = scope.upper) {
    const variable = scope.set.get(id.name)
    if (variable) return variable.defs.length > 0 ? variable : undefined
  }
  return undefined
}
/** The string an expression always holds: a string, a template or `+` chain of them, or a `const` given one; with `loose`, a template's other values read as empty. */
const known = (sourceCode: any, node: any, loose = false, depth = 0): string | undefined => {
  const at = unwrap(node)
  if (at?.type === "Literal") return typeof at.value === "string" ? at.value : undefined
  if (at?.type === "TemplateLiteral") {
    const values = at.expressions.map((value: any) => known(sourceCode, value, false, depth + 1) ?? (loose ? "" : undefined))
    return values.includes(undefined) ? undefined : at.quasis.map((quasi: any, i: number) => (quasi.value.cooked ?? "") + (values[i] ?? "")).join("")
  }
  if (at?.type === "BinaryExpression" && at.operator === "+") {
    const [left, right] = [known(sourceCode, at.left, false, depth + 1), known(sourceCode, at.right, false, depth + 1)]
    return left === undefined || right === undefined ? undefined : left + right
  }
  if (at?.type !== "Identifier" || depth > 8) return undefined
  const defs = variableAt(sourceCode, at)?.defs ?? []
  const def = defs.length === 1 ? defs[0] : undefined
  return def?.type === "Variable" && def.parent?.kind === "const" && def.node.id?.type === "Identifier" ? known(sourceCode, def.node.init, false, depth + 1) : undefined
}
/** Whether an argument is left out: missing, `undefined` or `void 0`. */
const omitted = (sourceCode: any, node: any): boolean => node === undefined || (node.type === "Identifier" && node.name === "undefined" && !variableAt(sourceCode, node))
  || (node.type === "UnaryExpression" && node.operator === "void" && node.argument?.type === "Literal")
/** Where a name is read, when it is given its value once. */
const readsOf = (sourceCode: any, declaration: any, id: any): any[] => {
  const variable = sourceCode.getDeclaredVariables(declaration).find((v: any) => v.identifiers.includes(id))
  if (!variable || variable.references.filter((r: any) => r.isWrite()).length > 1) return []
  return variable.references.filter((r: any) => r.isRead() && r.identifier !== id).map((r: any) => r.identifier)
}
/** Where a function declared or kept in a `const`, directly or through `useCallback`, is read; undefined when it is exported or nowhere read, so its callers are unknown. */
const functionReads = (sourceCode: any, fn: any): any[] | undefined => {
  let held = fn
  if (fn.type !== "FunctionDeclaration" && fn.parent?.type === "CallExpression" && fn.parent.arguments[0] === fn && KEEPS_CALLBACK.test(calleeName(fn.parent.callee))) held = fn.parent
  const at = fn.type === "FunctionDeclaration" ? fn : held.parent
  const id = at?.type === "FunctionDeclaration" ? at.id : at?.type === "VariableDeclarator" && at.init === held && at.id?.type === "Identifier" ? at.id : undefined
  if (!id || /^Export/.test((at.type === "VariableDeclarator" ? at.parent?.parent : at.parent)?.type ?? "")) return undefined
  const reads = readsOf(sourceCode, at, id)
  return reads.length > 0 ? reads : undefined
}
/** Whether a value is tested: negated, compared, a condition, or the left side of `&&`, `||` or `??`. */
const testedHere = (up: any, e: any): boolean => (up?.type === "UnaryExpression" && up.operator !== "void") || up?.type === "BinaryExpression" || (up?.type === "LogicalExpression" && up.left === e)
  || (/^(?:(?:If|While|DoWhile|For)Statement|ConditionalExpression)$/.test(up?.type ?? "") && up.test === e)
/** Whether a value has a method or property used on it, other than its opener cleared. */
const usedHere = (up: any, e: any): boolean => up?.type === "MemberExpression" && up.object === e && !up.computed && !callsOn(up, e, /^(?:then|catch|finally)$/)
  && !(up.property?.name === "opener" && up.parent?.type === "AssignmentExpression" && up.parent.left === up)

/**
 * Where a value goes once it is made: whether it is thrown away, and whether it reaches a test or a use. Both follow it through
 * type-only wrappers, `await`, the value of `&&`, `||`, `??`, `?:` and `,`, promise steps, and the callers of a function
 * that returns it, by name too.
 */
const valueFlow = (context: any) => {
  const sourceCode = context.sourceCode
  const services = sourceCode.parserServices
  const checker = services?.program?.getTypeChecker()
  const followed = new Set<any>()
  const resolving = new Set<any>()
  /** Whether an `on…` property is a handler: one the DOM declares, one typed to return nothing, or one the checker cannot see. */
  const handlerProperty = (member: any): boolean => {
    if (!checker || !services.esTreeNodeToTSNodeMap?.has(member)) return true
    const at = services.esTreeNodeToTSNodeMap.get(member)
    const symbol = checker.getSymbolAtLocation(at.name ?? at)
    const declarations = symbol?.declarations ?? []
    if (declarations.length === 0 || declarations.some((d: any) => services.program.isSourceFileDefaultLibrary(d.getSourceFile()))) return true
    const signatures = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(symbol, at)).getCallSignatures()
    return signatures.length > 0 && signatures.every((s: any) => checker.typeToString(checker.getReturnTypeOfSignature(s)) === "void")
  }
  /** Whether what a callback returns is thrown away where it is passed: a JSX `on…` prop, an `on…` handler, a listener or timer, `finally`, or a `then`, `catch` or `map` whose own value is. */
  const slotDrops = (fn: any): boolean => {
    const caller = fn.parent
    if (caller?.type === "JSXExpressionContainer") {
      const attribute = caller.parent?.type === "JSXAttribute" ? caller.parent.name : undefined
      return /^on(?:[A-Za-z]|$)/.test(attribute?.type === "JSXNamespacedName" ? attribute.namespace?.name : attribute?.name ?? "")
    }
    if (caller?.type === "AssignmentExpression" && caller.right === fn && caller.left?.type === "MemberExpression" && /^on[a-z]+$/.test(caller.left.property?.name ?? "")) return handlerProperty(caller.left)
    if (caller?.type !== "CallExpression" || !caller.arguments.includes(fn)) return false
    const name = calleeName(caller.callee)
    if (DISCARDS_RESULT.test(name)) return true
    if (caller.callee?.type !== "MemberExpression") return false
    if (name === "map" || name === "flatMap") return caller.arguments[0] === fn && dropped(caller, false)
    return name === "finally" || ((name === "then" || name === "catch") && dropped(caller))
  }
  /** Whether every caller of a function throws away what it returns, where it passes or calls the function by name. */
  const returnDropped = (fn: any): boolean => {
    if (slotDrops(fn)) return true
    const reads = functionReads(sourceCode, fn)
    if (reads === undefined) return false
    if (resolving.has(fn)) return true
    resolving.add(fn)
    try {
      return reads.every((id) => slotDrops(id) || (id.parent?.type === "CallExpression" && id.parent.callee === id && dropped(id.parent)))
    } finally {
      resolving.delete(fn)
    }
  }
  /**
   * Whether an expression's value, or the value its promise settles to, is thrown away: a statement, `void`, a test or comparison,
   * a property used on it, a function whose callers drop what it returns, or a promise chain that does. A later `then` whose callback
   * takes a parameter keeps the value; `catch` and `finally` pass it on. A list of values is not thrown away by a property used on it.
   */
  const dropped = (e: any, one = true): boolean => {
    const up = e.parent
    if (up?.type === "ExpressionStatement") return true
    if (up?.type === "UnaryExpression" || up?.type === "BinaryExpression" || ((up?.type === "IfStatement" || up?.type === "WhileStatement" || up?.type === "DoWhileStatement") && up.test === e)) return true
    if (up?.type === "AwaitExpression" || SEE_THROUGH.test(up?.type ?? "")) return dropped(up, one)
    if (up?.type === "LogicalExpression") return (up.operator === "&&" && up.left === e) || dropped(up, one)
    if (up?.type === "ConditionalExpression") return up.test === e || dropped(up, one)
    if (up?.type === "SequenceExpression") return up.expressions.at(-1) !== e || dropped(up, one)
    if (up?.type === "ArrowFunctionExpression" && up.body === e) return returnDropped(up)
    if (up?.type === "ReturnStatement") {
      let fn = up.parent
      while (fn && !FUNCTION.test(fn.type)) fn = fn.parent
      return fn !== undefined && fn !== null && returnDropped(fn)
    }
    if (one && usedHere(up, e)) return true
    if (callsOn(up, e, /^(?:catch|finally)$/)) return dropped(up.parent, one)
    if (!callsOn(up, e, /^then$/)) return false
    const [kept] = up.parent.arguments
    if (kept === undefined || (kept.type === "Identifier" && kept.name === "undefined") || (kept.type === "Literal" && kept.value === null)) return dropped(up.parent, one)
    return FUNCTION.test(kept.type) && kept.params.length === 0
  }
  /** Whether what a function returns reaches `end` where it is passed to `then` or `catch` or called, by name too. */
  const returns = (fn: any, end: (up: any, e: any) => boolean): boolean => {
    const caller = fn.parent
    if (caller?.type === "CallExpression" && caller.arguments.includes(fn) && /^(?:then|catch)$/.test(calleeName(caller.callee)) && caller.callee.type === "MemberExpression") return reaches(caller, end)
    if (!FUNCTION.test(fn.type) || followed.has(fn)) return false
    followed.add(fn)
    try {
      return (functionReads(sourceCode, fn) ?? []).some((id) => returns(id, end) || (id.parent?.type === "CallExpression" && id.parent.callee === id && reaches(id.parent, end)))
    } finally {
      followed.delete(fn)
    }
  }
  /** Whether an expression's value, or the value its promise settles to, reaches `end`, through what passes it on and the names that hold it. */
  const reaches = (e: any, end: (up: any, e: any) => boolean): boolean => {
    const up = e.parent
    if (end(up, e)) return true
    if (up?.type === "AwaitExpression" || SEE_THROUGH.test(up?.type ?? "")) return reaches(up, end)
    if ((up?.type === "LogicalExpression" && up.right === e) || (up?.type === "ConditionalExpression" && up.test !== e) || (up?.type === "SequenceExpression" && up.expressions.at(-1) === e)) return reaches(up, end)
    if (callsOn(up, e, /^(?:catch|finally)$/)) return reaches(up.parent, end)
    if (callsOn(up, e, /^then$/)) {
      const [next] = up.parent.arguments
      if (next === undefined || (next.type === "Identifier" && next.name === "undefined") || (next.type === "Literal" && next.value === null)) return reaches(up.parent, end)
      const param = FUNCTION.test(next.type) ? next.params[0] : undefined
      return param?.type === "Identifier" && readsOf(sourceCode, next, param).some((id) => reaches(id, end))
    }
    if (up?.type === "ArrowFunctionExpression" && up.body === e) return returns(up, end)
    if (up?.type === "ReturnStatement") {
      let fn = up.parent
      while (fn && !FUNCTION.test(fn.type)) fn = fn.parent
      return Boolean(fn) && returns(fn, end)
    }
    return up?.type === "VariableDeclarator" && up.init === e && up.id?.type === "Identifier" && readsOf(sourceCode, up, up.id).some((id) => reaches(id, end))
  }
  return { dropped, reaches }
}
/** Whether a call is the browser's `window.open`: `open`, `window.open`, `self.open` or `globalThis.open`, none of them a name the file declares. */
const opensWindow = (sourceCode: any, node: any): boolean => {
  const callee = unwrap(node.callee)
  if (callee?.type === "Identifier") return callee.name === "open" && !variableAt(sourceCode, callee)
  if (callee?.type !== "MemberExpression" || callee.computed || callee.property?.name !== "open") return false
  const object = unwrap(callee.object)
  return object?.type === "Identifier" ? /^(?:window|globalThis|self)$/.test(object.name) && !variableAt(sourceCode, object) : named(object, /^window$/)
}
/** The features a `window.open` call passes; undefined when a part not known could be a feature, where a template's part not after `=` is not known. */
const featuresOf = (sourceCode: any, node: any): string | undefined => {
  const at = unwrap(node)
  const whole = at?.type !== "TemplateLiteral" || at.expressions.every((value: any, i: number) => /=\s*$/.test(at.quasis[i].value.cooked ?? "") || known(sourceCode, value) !== undefined)
  return whole ? known(sourceCode, node, true) : undefined
}
/** The `window.open` hazards: a window that can navigate this page thrown away, and noopener with a test or use of the window it makes null. */
const checkWindowOpen = (context: any, flow: ReturnType<typeof valueFlow>, node: any) => {
  const sourceCode = context.sourceCode
  const args = node.arguments ?? []
  if (!opensWindow(sourceCode, node) || args.slice(0, 3).some((a: any) => a.type === "SpreadElement")) return
  const [url, target, given] = args
  if (/^_(?:self|parent|top)$/.test(known(sourceCode, target, true) ?? "")) return
  const third = omitted(sourceCode, given) ? undefined : given
  const severed = /noopener|noreferrer/.test(third === undefined ? "" : known(sourceCode, third, true) ?? "")
  const features = third === undefined ? "" : featuresOf(sourceCode, third)
  const tested = flow.reaches(node, testedHere)
  const used = flow.reaches(node, usedHere)
  const blank = url === undefined || /^(?:about:blank)?$/.test(known(sourceCode, url) ?? "-")
  if (blank && flow.reaches(node, (up, e) => usedHere(up, e) && up.property?.name === "document")) return
  const keep = "keep the window it returns, test it, and set its opener to null unless the popup posts back to this page, as a sign-in popup does"
  if (severed && (tested || used)) {
    context.report({ node: third, message: tested
      ? `window.open with "noopener" or "noreferrer" always returns null, so testing what it returns cannot tell a blocked popup: drop the option, ${keep}.`
      : `window.open with "noopener" or "noreferrer" always returns null, so what this does with the window it returns never runs, or throws: drop the option, ${keep}.` })
  } else if (features !== undefined && !severed && flow.dropped(node)) {
    const add = third === undefined || features === "" ? "pass \"noopener,noreferrer\" as its third argument"
      : third.type !== "Literal" ? "end its features with \",noopener,noreferrer\""
      : `add noopener,noreferrer to its features: ${JSON.stringify(`${features},noopener,noreferrer`)}`
    const callee = unwrap(node.callee)
    context.report({ node: callee.type === "Identifier" ? callee : callee.property, message: tested
      ? `window.open without "noopener" lets the opened page navigate this one, and with it window.open returns null, which this test would read as a blocked popup: ${keep}.`
      : used ? `window.open without "noopener" lets the opened page navigate this one, and with it window.open returns null, so what this does with the window it returns would fail: ${keep}.`
      : `window.open without "noopener" lets the opened page navigate this one: ${add}. A popup that posts back to this page, as a sign-in popup does, instead keeps the window it returns.` })
  }
}
/** The expression a value is, or the one a `const` given it once holds. */
const heldValue = (sourceCode: any, node: any): any => {
  const at = unwrap(node)
  if (at?.type !== "Identifier") return at
  const defs = variableAt(sourceCode, at)?.defs ?? []
  const def = defs.length === 1 ? defs[0] : undefined
  return def?.type === "Variable" && def.parent?.kind === "const" && def.node.id?.type === "Identifier" && def.node.init ? unwrap(def.node.init) : at
}
/** The windows a frame or popup posts back to. */
const FRAME_WINDOWS = /^(?:parent|opener|top)$/
/** Whether an expression is the window of a frame's parent, opener or top: read off the global object, kept in a `const` or destructured from it under any name, or one of several tried in turn. */
const frameWindow = (context: any, node: any, depth = 4): boolean => {
  const at = unwrap(node)
  if (at?.type === "LogicalExpression" && depth > 0) return frameWindow(context, at.left, depth - 1) || frameWindow(context, at.right, depth - 1)
  if (at?.type === "MemberExpression" && !at.computed && FRAME_WINDOWS.test(at.property?.name ?? "")) return globalPart(context, at.object) === "global"
  if (at?.type !== "Identifier") return false
  const bound = depth > 0 && !isGlobal(context, at) ? constBinding(context, at) : undefined
  if (bound && !bound.defaulted && bound.key === undefined && frameWindow(context, bound.init, depth - 1)) return true
  if (bound && !bound.defaulted && bound.key !== undefined && FRAME_WINDOWS.test(bound.key) && globalPart(context, bound.init) === "global") return true
  return named(at, FRAME_WINDOWS)
}
/** A message posted to `"*"` from a frame or popup, which any page that embeds or opened it reads; `"*"` as the fallback of `||` or `??` posts there whenever the first is missing. */
const checkPostMessage = (context: any, node: any) => {
  const callee = unwrap(node.callee)
  if (callee?.type !== "MemberExpression" || callee.computed || callee.property?.name !== "postMessage" || !frameWindow(context, callee.object)) return
  const tried = (value: any, depth = 0): any[] => {
    const at = heldValue(context.sourceCode, value)
    return at?.type === "LogicalExpression" && at.operator !== "&&" && depth < 4 ? [...tried(at.left, depth + 1), ...tried(at.right, depth + 1)] : [at]
  }
  const given = heldValue(context.sourceCode, node.arguments?.[1])
  const origin = given?.type === "ObjectExpression"
    ? given.properties.find((p: any) => p.type === "Property" && !p.computed && (p.key?.name ?? p.key?.value) === "targetOrigin")?.value
    : given
  const any = tried(origin).find((candidate) => known(context.sourceCode, candidate) === "*")
  if (any) context.report({ node: any, message: "postMessage to \"*\" hands the message to whatever page embeds or opened this one: name its origin." })
}
/** Words that say a function is a stub. */
const STUB = /\b(?:not (?:yet )?implemented|unimplemented)\b/i
/** The text an argument spells out, its unknown parts read as empty. */
const said = (sourceCode: any, node: any): string => node?.type === "BinaryExpression" && node.operator === "+"
  ? said(sourceCode, node.left) + said(sourceCode, node.right) : known(sourceCode, node, true) ?? ""
/** Whether a call or `new` makes an error: its callee is a constructor named for one, `Error`, `…Error` or `…Exception`, not a function such as `setError` that only takes one. */
const makesError = (node: any): boolean => /^(?:NewExpression|CallExpression)$/.test(node?.type ?? "") && /^(?:[A-Z]\w*)?(?:Error|Exception)$/.test(calleeName(node.callee))
/** Whether a `new` makes an error whose class's name says it is not implemented, whatever its message: `NotImplementedError`, `Unimplemented`. */
const namedStub = (node: any): boolean => node?.type === "NewExpression" && /^(?:Not(?:Yet)?Implemented|Unimplemented)(?:Error|Exception)?$/.test(calleeName(node.callee))
/** Whether a node fails as a stub: an error made with a message saying it is not implemented or of a class named for one, `Effect.die` or `Effect.fail` with one, or such a message thrown. */
const stubbed = (sourceCode: any, node: any): boolean => {
  if (node.type === "ThrowStatement") {
    const thrown = unwrap(node.argument)
    return !makesError(thrown) && !namedStub(thrown) && STUB.test(said(sourceCode, /^(?:NewExpression|CallExpression)$/.test(thrown?.type ?? "") ? thrown.arguments?.[0] : thrown))
  }
  const callee = node.callee
  const effect = node.type === "CallExpression" && callee?.type === "MemberExpression" && !callee.computed && /^(?:Effect|Exit)$/.test(callee.object?.name ?? "") && /^(?:die|dieMessage|fail)$/.test(callee.property?.name ?? "")
  return namedStub(node) || ((effect || makesError(node)) && STUB.test(said(sourceCode, node.arguments?.[0])))
}
/** Whether a member reads `eval` from the window, `window.eval` or `top["eval"]`, outside what no-eval sees. */
const windowEval = (sourceCode: any, node: any): boolean => {
  if ((node.computed ? node.property?.value : node.property?.name) !== "eval") return false
  const object = unwrap(node.object)
  const frames = /^(?:window|self|top|parent|frames)$/
  return object?.type === "Identifier" ? frames.test(object.name) && !variableAt(sourceCode, object) : named(object, frames)
}

type Visitors = Record<string, (node: any) => void>
/** Visitors joined: where two handle the same node, both run. */
const mergeVisitors = (...all: Visitors[]): Visitors => {
  const merged: Visitors = {}
  for (const visitors of all) for (const [key, visit] of Object.entries(visitors)) {
    const before = merged[key]
    merged[key] = before ? (node) => { before(node); visit(node) } : visit
  }
  return merged
}
/** The variable a name reads, found from where it is read outward. */
const variableOf = (sourceCode: any, name: any): any => {
  let scope = sourceCode.getScope(name)
  while (scope && !scope.set.has(name.name)) scope = scope.upper
  return scope?.set.get(name.name)
}
/** Whether a name reads the global of that name: nothing in the file declares it. */
const isGlobal = (context: any, name: any): boolean => {
  const variable = variableOf(context.sourceCode, name)
  return !variable || variable.defs.length === 0
}
/**
 * The declaration a name is bound by, alone, a `const` or a `let` never assigned again but by `except`: its declarator and,
 * when it is destructured, the key it is read from.
 */
const constBinding = (context: any, name: any, except?: any): { init: any; key?: string; defaulted?: boolean } | undefined => {
  const variable = name?.type === "Identifier" ? variableOf(context.sourceCode, name) : undefined
  const def = variable?.defs.length === 1 ? variable.defs[0] : undefined
  if (def?.type !== "Variable" || !def.node.init) return undefined
  if (def.parent?.kind !== "const" && variable.references.some((reference: any) => reference.isWrite() && !reference.init && reference.identifier !== except)) return undefined
  if (def.node.id === def.name) return { init: def.node.init }
  const property = def.node.id.type === "ObjectPattern" && def.node.id.properties.find((p: any) => p.type === "Property" && (p.value === def.name || p.value?.left === def.name))
  const key = property && (property.computed ? extractStaticString(property.key) : property.key?.name ?? extractStaticString(property.key))
  return key ? { init: def.node.init, key, defaulted: property.value?.type === "AssignmentPattern" } : undefined
}
/** An expression without what only the types see: `!`, `as`, `satisfies`, `?.`. */
const bare = (node: any): any => /^(?:TSNonNullExpression|TSAsExpression|TSSatisfiesExpression|TSTypeAssertion|ChainExpression)$/.test(node?.type ?? "") ? bare(node.expression) : node

const EFFECT_HOOK_MSG = `No effect hooks: shared state lives in the spec-backed Machine (${WRITING_REF}).`
const TIMER_MSG = `No timers: wait with Effect in VibeLang, or let the Machine say when (${WRITING_REF}).`
const BANNED_SCHEDULING = new Map<string, string>([
  ...["useEffect", "useLayoutEffect", "useInsertionEffect"].map((name) => [name, EFFECT_HOOK_MSG] as const),
  ...["setTimeout", "setInterval", "setImmediate", "queueMicrotask", "requestAnimationFrame", "requestIdleCallback"].map((name) => [name, TIMER_MSG] as const),
])
/** A class component's methods that run after it renders, as an effect hook does; an error boundary's are not among them. */
const LIFECYCLE = /^(?:componentDidMount|componentDidUpdate|componentWillUnmount|getSnapshotBeforeUpdate|(?:UNSAFE_)?componentWill(?:Mount|Update|ReceiveProps))$/
/** Timers reached other than by name: a computed or quoted key, `Reflect.get`, a class component's lifecycle, `scheduler.wait` of node:timers/promises however it is imported or destructured. */
const schedulingVisitors = (found: any[]): Visitors => {
  const schedulers = new Set<string>()
  const modules = new Set<string>()
  const banned = (key: any) => {
    const message = BANNED_SCHEDULING.get(extractStaticString(key) ?? "")
    if (message) found.push({ node: key, message })
  }
  return {
    ImportDeclaration(node) {
      if (!/^(?:node:)?timers\/promises$/.test(node.source?.value ?? "")) return
      for (const specifier of node.specifiers ?? []) {
        if (specifier.type !== "ImportSpecifier") modules.add(specifier.local.name)
        else if ((specifier.imported?.name ?? specifier.imported?.value) === "scheduler") schedulers.add(specifier.local.name)
      }
    },
    MemberExpression(node) {
      if (node.computed) banned(node.property)
      const object = node.object
      if (memberPropName(node) === "wait" && ((object?.type === "Identifier" && schedulers.has(object.name))
        || (object?.type === "MemberExpression" && memberPropName(object) === "scheduler" && object.object?.type === "Identifier" && modules.has(object.object.name)))) {
        found.push({ node: node.property, message: TIMER_MSG })
      }
    },
    CallExpression(node) {
      const callee = node.callee
      if (callee?.type === "MemberExpression" && callee.object?.type === "Identifier" && callee.object.name === "Reflect" && memberPropName(callee) === "get") banned(node.arguments?.[1])
    },
    "ObjectPattern > Property"(node: any) {
      if (node.computed || node.key?.type !== "Identifier") banned(node.key)
    },
    VariableDeclarator(node) {
      const init = node.init?.type === "AwaitExpression" ? node.init.argument : bare(node.init)
      const timers = (init?.type === "ImportExpression" && /^(?:node:)?timers\/promises$/.test(extractStaticString(init.source) ?? "")) || (init?.type === "Identifier" && modules.has(init.name))
      const scheduler = (init?.type === "Identifier" && schedulers.has(init.name)) || (init?.type === "MemberExpression" && memberPropName(init) === "scheduler" && init.object?.type === "Identifier" && modules.has(init.object.name))
      if (node.id?.type === "Identifier" && timers) modules.add(node.id.name)
      if (node.id?.type === "Identifier" && scheduler) schedulers.add(node.id.name)
      if (node.id?.type !== "ObjectPattern" || !(timers || scheduler)) return
      for (const property of node.id.properties) {
        const key = property.type === "Property" ? (property.computed ? extractStaticString(property.key) : property.key?.name ?? property.key?.value) : undefined
        if (timers && key === "scheduler" && property.value?.type === "Identifier") schedulers.add(property.value.name)
        if (scheduler && key === "wait") found.push({ node: property.key, message: TIMER_MSG })
      }
    },
    "MethodDefinition, PropertyDefinition"(node) {
      const name = !node.computed && node.key?.type === "Identifier" ? node.key.name : extractStaticString(node.key)
      if (!node.static && LIFECYCLE.test(name ?? "") && node.parent?.parent?.superClass) found.push({ node: node.key, message: EFFECT_HOOK_MSG })
    },
  }
}

const SNAPSHOT_MATCHERS = new Set(["toMatchSnapshot", "toMatchInlineSnapshot", "toMatchFileSnapshot", "toHaveScreenshot", "toMatchScreenshot", "toThrowErrorMatchingSnapshot", "toThrowErrorMatchingInlineSnapshot"])
const TEST_LIBRARIES = /^(?:vitest|@effect\/vitest)$/
const RUNNERS = /^(?:it|test|describe|suite)$/
const MOCK_MSG = `No mocks of your own code: run it, and fake only a service at its network boundary (${TESTS_REF}).`
const NODE_TEST_MSG = `Tests run on Vitest, not node:test (${STACK_REF}).`
const SKIP_MSG = `A test is never skipped: fix what it finds, or say in your summary which test should go and why (${TESTS_REF}).`
const TODO_MSG = `A todo placeholder is not a test: write the test that walks the story, or leave the story uncited (${TESTS_REF}).`
const workspaceNamesCache = new Map<string, Set<string>>()
/** The names of the packages of the workspace: what a test imports by one of them is the project's own code. */
const workspaceNames = (root: string): Set<string> => {
  let names = workspaceNamesCache.get(root)
  if (!names) {
    names = new Set()
    for (const dir of workspaceMemberDirs(root)) {
      try {
        const name = (JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as { name?: unknown }).name
        if (typeof name === "string") names.add(name)
      } catch { continue }
    }
    workspaceNamesCache.set(root, names)
  }
  return names
}
/** Whether a module a test names is the project's own: a path, a `#` import, or a package of the workspace. */
const ownModule = (specifier: any, own: Set<string>): boolean => {
  const source = bare(specifier?.type === "ImportExpression" ? specifier.source : specifier)
  const named = extractStaticString(source) ?? extractDynamicPrefix(source) ?? ""
  const pkg = named.startsWith("@") ? named.split("/").slice(0, 2).join("/") : named.split("/")[0]!
  return /^(?:\.\.?)?\/|^#/.test(named) || own.has(pkg)
}
/** The properties of a call's callee, root first, through the calls that make it: `it.skip.each([…])` gives it, skip, each. */
const calleeChain = (callee: any): { root: any; links: { name: string | undefined; args?: any[] }[] } => {
  const links: { name: string | undefined; args?: any[] }[] = []
  let at = bare(callee)
  let args: any[] | undefined
  for (;;) {
    if (at?.type === "CallExpression") { args = at.arguments; at = bare(at.callee); continue }
    if (at?.type !== "MemberExpression") break
    links.unshift({ name: memberPropName(at), ...(args ? { args } : {}) })
    args = undefined
    at = bare(at.object)
  }
  return { root: at, links }
}
/** Whether a skip runs whatever happens: no argument, a note alone, or `true` first. */
const unconditional = (args: any[]): boolean => {
  const first = args[0] === undefined ? undefined : bare(args[0])
  return first === undefined || (first.type === "Literal" && (first.value === true || typeof first.value === "string")) || (first.type === "TemplateLiteral" && args.length === 1)
}
/** Whether a call runs as soon as the function it is in does: its body, a statement of its body, or what that statement returns. */
const atOnce = (node: any, fn: any): boolean => {
  const statement = node.parent?.type === "ReturnStatement" || node.parent?.type === "ExpressionStatement" ? node.parent : undefined
  return fn.body === node || (Boolean(statement) && statement.parent?.type === "BlockStatement" && statement.parent.parent === fn)
}
/** What a test file may not do: compare a snapshot, mock the project's own code, skip a test or leave one unwritten, run on node:test. */
const testsVisitors = (context: any, root: string): Visitors => {
  const vis = new Set(["vi", "vitest"])
  const viSpaces = new Set<string>()
  const runners = new Set<string>()
  const layers = new Set<string>()
  const ownImports = new Set<string>()
  const own = workspaceNames(root)
  const ownCode = (specifier: any) => ownModule(specifier, own) && !/(^|[\\/])test[\\/]/.test(relative(root, resolve(dirname(context.filename), extractStaticString(bare(specifier?.type === "ImportExpression" ? specifier.source : specifier)) ?? "")))
  const runner = (node: any, depth = 3): boolean => {
    const at = bare(node)
    if (at?.type !== "Identifier") return false
    if (RUNNERS.test(at.name) || runners.has(at.name)) return true
    const def = variableOf(context.sourceCode, at)?.defs[0]
    if (def?.type === "Parameter" && /Function/.test(def.node?.type) && def.node.params[0] === def.name) {
      const call = def.node.parent
      const chain = call?.type === "CallExpression" && call.arguments.includes(def.node) ? calleeChain(call.callee) : undefined
      if (chain && ((chain.root?.type === "Identifier" && layers.has(chain.root.name)) || (runner(chain.root, depth - 1) && chain.links.some((link) => link.name === "layer")))) return true
    }
    const bound = depth > 0 ? constBinding(context, at) : undefined
    return Boolean(bound) && bound!.key === undefined && runner(calleeChain(bare(bound!.init)?.type === "CallExpression" ? bare(bound!.init).callee : bound!.init).root, depth - 1)
  }
  const isVi = (node: any, depth = 3): boolean => {
    const at = bare(node)
    if (at?.type === "MemberExpression") return at.object?.type === "Identifier" && viSpaces.has(at.object.name) && /^(?:vi|vitest)$/.test(memberPropName(at) ?? "")
    if (at?.type !== "Identifier") return false
    const bound = vis.has(at.name) || depth <= 0 ? undefined : constBinding(context, at)
    return vis.has(at.name) || (bound?.key === undefined && Boolean(bound) && isVi(bound!.init, depth - 1))
  }
  const viMethod = (callee: any): string | undefined => {
    const at = bare(callee)
    if (at?.type === "MemberExpression") return isVi(at.object) ? memberPropName(at) : undefined
    const bound = at?.type === "Identifier" ? constBinding(context, at) : undefined
    return bound?.key !== undefined && isVi(bound.init) ? bound.key : undefined
  }
  const ownValue = (node: any, depth = 3): boolean => {
    const at = node?.type === "AwaitExpression" ? node.argument : bare(node)
    switch (at?.type) {
      case "ImportExpression": return ownCode(at)
      case "MemberExpression": return ownValue(at.object, depth)
      case "LogicalExpression": return ownValue(at.left, depth) || ownValue(at.right, depth)
      case "ConditionalExpression": return ownValue(at.consequent, depth) || ownValue(at.alternate, depth)
      case "Identifier": {
        if (ownImports.has(at.name)) return true
        const bound = depth > 0 ? constBinding(context, at) : undefined
        return Boolean(bound) && ownValue(bound!.init, depth - 1)
      }
      default: return false
    }
  }
  const skipsAtOnce = (node: any) => {
    if (!unconditional(node.arguments ?? [])) return false
    let fn = node.parent
    while (fn && !FUNCTION.test(fn.type)) fn = fn.parent
    if (!fn || !atOnce(node, fn)) return false
    const param = fn.params?.[0]
    const callee = bare(node.callee)
    const named = callee?.type === "Identifier" ? callee.name === "skip" && param?.type === "ObjectPattern" && param.properties.some((p: any) => p.value?.type === "Identifier" && p.value.name === "skip" && (p.key?.name ?? p.key?.value) === "skip")
      : callee?.type === "MemberExpression" && memberPropName(callee) === "skip" && callee.object?.type === "Identifier" && param?.type === "Identifier" && param.name === callee.object.name
    return Boolean(named) && fn.parent?.type === "CallExpression" && fn.parent.arguments.includes(fn) && runner(calleeChain(fn.parent.callee).root)
  }
  return {
    ImportDeclaration(node) {
      const source = node.source?.value
      if (source === "node:test") context.report({ node: node.source, message: NODE_TEST_MSG })
      for (const specifier of node.specifiers ?? []) {
        const imported = specifier.imported?.name ?? specifier.imported?.value
        if (TEST_LIBRARIES.test(source ?? "") && specifier.type !== "ImportSpecifier") viSpaces.add(specifier.local.name)
        if (TEST_LIBRARIES.test(source ?? "") && specifier.type === "ImportSpecifier") {
          if (imported === "vi" || imported === "vitest") vis.add(specifier.local.name)
          if (RUNNERS.test(imported ?? "")) runners.add(specifier.local.name)
          if (imported === "layer") layers.add(specifier.local.name)
        }
        if (ownCode(node.source)) ownImports.add(specifier.local.name)
      }
    },
    ImportExpression(node) {
      if (extractStaticString(node.source) === "node:test") context.report({ node: node.source, message: NODE_TEST_MSG })
    },
    CallExpression(node) {
      const callee = bare(node.callee)
      const name = callee?.type === "MemberExpression" ? memberPropName(callee) : undefined
      if (name && SNAPSHOT_MATCHERS.has(name)) {
        context.report({ node: callee.property, message: `No snapshots or screenshots: assert what a user can observe (${TESTS_REF}).` })
      }
      const [first] = node.arguments ?? []
      const method = viMethod(node.callee)
      if (/^(?:mock|doMock|importMock)$/.test(method ?? "") && ownModule(first, own)) context.report({ node: first.type === "ImportExpression" ? first.source : first, message: MOCK_MSG })
      if (method === "spyOn" && ownValue(first)) context.report({ node: first, message: MOCK_MSG })
      if (skipsAtOnce(node)) context.report({ node, message: SKIP_MSG })
      if (node.parent?.type === "CallExpression" && node.parent.callee === node) return
      const chain = calleeChain(node.callee)
      if (!runner(chain.root)) return
      const constant = (link: { name: string | undefined; args?: any[] }, value: boolean) => link.args?.length === 1 && link.args[0].type === "Literal" && link.args[0].value === value
      const skipped = chain.links.find((link) => link.name === "skip" || link.name === "todo" || (link.name === "skipIf" && constant(link, true)) || (link.name === "runIf" && constant(link, false)))
      if (skipped) context.report({ node: node.callee, message: skipped.name === "todo" ? TODO_MSG : SKIP_MSG })
      else if (node.arguments.length === 1 && extractStaticString(node.arguments[0]) !== undefined && !chain.links.some((link) => link.args || /^(?:extend|scoped|override|layer)$/.test(link.name ?? ""))) context.report({ node, message: TODO_MSG })
    },
  }
}

const VITE_SECRET_MSG = "A VITE_ variable is compiled into the page anyone can read: keep the secret in the server's environment."
/** Methods that give back the string they are called on, or one made of it alone. */
const SAME_TEXT = /^(?:trim|trimStart|trimEnd|toString|normalize|toLowerCase|toUpperCase)$/
/** Whether an expression is no value: `undefined`, `void 0`, `null` or `""`. */
const nothing = (node: any): boolean => {
  const at = bare(node)
  return (at?.type === "Identifier" && at.name === "undefined") || (at?.type === "Literal" && (at.value === null || at.value === "")) || (at?.type === "UnaryExpression" && at.operator === "void")
}
/** The stage a call is in a pipe of: what flows into it, `x` of `x.pipe(stage)` or of `pipe(x, stage)`. */
const pipedInto = (call: any): any => {
  const pipe = call.parent
  if (pipe?.type !== "CallExpression" || !pipe.arguments.includes(call)) return undefined
  const callee = bare(pipe.callee)
  return callee?.type === "MemberExpression" && memberPropName(callee) === "pipe" ? callee.object : callee?.type === "Identifier" && callee.name === "pipe" && pipe.arguments[0] !== call ? pipe.arguments[0] : undefined
}
/** What a fallback function gives: `"dev"` of `() => Config.succeed("dev")`. */
const succeeded = (context: any, fn: any): any => {
  const body = /Function/.test(fn?.type ?? "") ? bare(fn.body) : undefined
  return body?.type === "CallExpression" && /^(?:Config|Effect)\.succeed$/.test(dottedName(context, body.callee) ?? "") ? body.arguments[0] : undefined
}
/** A known default for a secret read from the environment, and a secret that `import.meta.env` would compile into the page. */
const secretsVisitors = (context: any): Visitors => {
  const inTest = /(^|[\\/])test[\\/]|\.(?:test|spec)\.[^\\/]+$|(?:^|[\\/])(?:vitest|test)\.setup\.[^\\/]+$/.test(relative(context.cwd, context.filename))
  const keyOf = (member: any): string | undefined => member.computed ? extractStaticString(member.property) : member.property?.name
  const keyName = (property: any): string | undefined => property.computed ? extractStaticString(property.key) : property.key?.type === "Identifier" ? property.key.name : property.key?.value
  const metaPart = (node: any, depth = 3): "meta" | "env" | undefined => {
    const at = bare(node)
    if (at?.type === "MetaProperty") return "meta"
    if (at?.type === "MemberExpression") return metaPart(at.object, depth) === "meta" && keyOf(at) === "env" ? "env" : undefined
    if (at?.type === "ObjectExpression") return at.properties.some((property: any) => property.type === "SpreadElement" && metaPart(property.argument, depth) === "env") ? "env" : undefined
    const bound = depth > 0 ? constBinding(context, at) : undefined
    const base = bound && metaPart(bound.init, depth - 1)
    return bound?.key === undefined ? base : base === "meta" && bound.key === "env" ? "env" : undefined
  }
  const patternPart = (pattern: any): "meta" | "env" | undefined => {
    const parent = pattern.parent
    if (parent?.type === "VariableDeclarator" && parent.id === pattern) return metaPart(parent.init)
    if (parent?.type === "AssignmentPattern" && parent.left === pattern) return metaPart(parent.right) ?? patternPart(parent)
    return parent?.type === "Property" && parent.value === pattern && parent.parent?.type === "ObjectPattern" && patternPart(parent.parent) === "meta" && keyName(parent) === "env" ? "env" : undefined
  }
  const envObject = (node: any, depth = 3): boolean => {
    const at = bare(node)
    if (at?.type === "MemberExpression") return keyOf(at) === "env"
    if (at?.type !== "Identifier") return false
    if (at.name === "env") return true
    const bound = depth > 0 ? constBinding(context, at) : undefined
    return Boolean(bound) && (bound!.key === undefined ? envObject(bound!.init, depth - 1) : bound!.key === "env")
  }
  const envSecret = (node: any, depth = 3, except?: any): string | undefined => {
    const at = bare(node)
    if (at?.type === "CallExpression" && at.arguments.length === 0 && at.callee?.type === "MemberExpression" && SAME_TEXT.test(memberPropName(at.callee) ?? "")) return envSecret(at.callee.object, depth)
    if (at?.type === "LogicalExpression" && (at.operator === "??" || at.operator === "||")) return envSecret(at.left, depth) ?? envSecret(at.right, depth)
    const name = at?.type === "MemberExpression" && envObject(at.object) ? keyOf(at) : undefined
    if (name !== undefined) return SECRET_NAME.test(name) ? name : undefined
    const def = at?.type === "Identifier" ? variableOf(context.sourceCode, at)?.defs[0] : undefined
    if (def?.type === "Parameter" && def.name.parent?.type === "AssignmentPattern" && def.name.parent.left === def.name) return depth > 0 ? envSecret(def.name.parent.right, depth - 1) : undefined
    const bound = depth > 0 ? constBinding(context, at, except) : undefined
    if (!bound || bound.defaulted) return undefined
    return bound.key === undefined ? envSecret(bound.init, depth - 1) : envObject(bound.init) && SECRET_NAME.test(bound.key) ? bound.key : undefined
  }
  const tested = (test: any, except?: any): { name: string; set: boolean } | undefined => {
    const at = bare(test)
    if (at?.type === "UnaryExpression" && at.operator === "!") {
      const inner = tested(at.argument, except)
      return inner && { name: inner.name, set: !inner.set }
    }
    if (at?.type === "BinaryExpression" && /^[!=]==?$/.test(at.operator)) {
      const side = nothing(at.right) ? at.left : nothing(at.left) ? at.right : undefined
      const name = side && envSecret(side, 3, except)
      return name === undefined ? undefined : { name, set: at.operator.startsWith("!") }
    }
    const name = envSecret(at, 3, except)
    return name === undefined ? undefined : { name, set: true }
  }
  const noDefault = (name: string | undefined, fallback: any) => {
    if (inTest || name === undefined) return
    let value = bare(fallback)
    for (let depth = 0; depth < 4; depth++) {
      if (value?.type === "Identifier") {
        const bound = constBinding(context, value)
        value = bound?.key === undefined ? bare(bound?.init) : undefined
      } else if (value?.type === "CallExpression" && /^(?:Redacted\.make|Secret\.fromString|Config\.succeed|Effect\.succeed)$/.test(dottedName(context, value.callee) ?? "")) value = bare(value.arguments[0])
      else break
    }
    if ((value?.type === "Literal" && typeof value.value === "string" && value.value !== "") || (value?.type === "TemplateLiteral" && value.quasis.some((q: any) => q.value.cooked))) {
      context.report({ node: fallback, message: `No default for ${name}: a missing secret fails at startup instead of running with a known value.` })
    }
  }
  const configSecret = (node: any): string | undefined => {
    const at = bare(node)
    const callee = at?.type === "CallExpression" ? bare(at.callee) : undefined
    if (callee?.type === "MemberExpression" && memberPropName(callee) === "pipe") return configSecret(callee.object)
    const name = /^Config\.\w+$/.test(dottedName(context, callee) ?? "") ? extractStaticString(at.arguments[0]) : undefined
    return name !== undefined && SECRET_NAME.test(name) ? name : undefined
  }
  const vite = (name: unknown) => typeof name === "string" && /^VITE_/.test(name) && SECRET_NAME.test(name)
  return {
    MemberExpression(node) {
      if (vite(keyOf(node)) && metaPart(node.object) === "env") context.report({ node: node.property, message: VITE_SECRET_MSG })
    },
    ObjectPattern(node) {
      if (patternPart(node) === "env") for (const property of node.properties) if (property.type === "Property" && vite(keyName(property))) context.report({ node: property.key, message: VITE_SECRET_MSG })
    },
    LogicalExpression(node) {
      if (node.operator === "??" || node.operator === "||") noDefault(envSecret(node.left), node.right)
    },
    AssignmentExpression(node) {
      if (node.operator === "??=" || node.operator === "||=") noDefault(envSecret(node.left, 3, node.left), node.right)
    },
    IfStatement(node) {
      const only = node.consequent?.type === "BlockStatement" && node.consequent.body.length === 1 ? node.consequent.body[0] : node.consequent
      const assigned = only?.type === "ExpressionStatement" ? bare(only.expression) : undefined
      if (assigned?.type !== "AssignmentExpression" || assigned.operator !== "=" || node.alternate) return
      const test = tested(node.test, assigned.left)
      if (test && !test.set && envSecret(assigned.left, 3, assigned.left) === test.name) noDefault(test.name, assigned.right)
    },
    ConditionalExpression(node) {
      const test = tested(node.test)
      if (test && envSecret(test.set ? node.consequent : node.alternate) === test.name) noDefault(test.name, test.set ? node.alternate : node.consequent)
    },
    CallExpression(node) {
      const name = dottedName(context, node.callee)
      if (name !== "Config.withDefault" && name !== "Config.orElse") return
      const [first, second] = node.arguments
      const fallback = second ?? first
      noDefault(configSecret(second ? first : pipedInto(node)), name === "Config.orElse" ? succeeded(context, fallback) : fallback)
    },
    VariableDeclarator(node) {
      if (node.id?.type !== "ObjectPattern" || !envObject(node.init)) return
      for (const property of node.id.properties) {
        const name = property.type === "Property" ? keyName(property) : undefined
        if (property.value?.type === "AssignmentPattern" && typeof name === "string" && SECRET_NAME.test(name)) noDefault(name, property.value.right)
      }
    },
  }
}

const CONSOLE_MSG = `No console: report through the Machine or Effect (${WRITING_REF}).`
const GLOBAL_OBJECT = /^(?:globalThis|window|self)$/
/** Whether a read of `console` emits no call to it: a member read, which no-console judges, a type, or a test's spy, which silences or watches it. */
const quietConsoleRead = (read: any): boolean => {
  let at = read
  while (at.parent?.type === "TSQualifiedName" && at.parent.left === at) at = at.parent
  const parent = at.parent
  if (at !== read) return parent?.type === "TSTypeQuery" || parent?.type === "TSTypeReference"
  return (parent?.type === "MemberExpression" && parent.object === read) || parent?.type === "TSTypeQuery" || (parent?.type === "UnaryExpression" && parent.operator === "typeof")
    || (parent?.type === "CallExpression" && parent.arguments[0] === read && (bare(parent.callee)?.type === "Identifier" ? bare(parent.callee).name : bare(parent.callee)?.type === "MemberExpression" ? memberPropName(bare(parent.callee)) : undefined) === "spyOn")
}
/** What an expression is of the global object: the global itself, its console, or neither, through `const` aliases, destructuring, `as`, `!` and Reflect.get. */
const globalPart = (context: any, node: any, depth = 4): "global" | "console" | undefined => {
  const at = bare(node)
  const part = (base: "global" | "console" | undefined, key: string | undefined) => base !== "global" ? undefined : key === "console" ? "console" : GLOBAL_OBJECT.test(key ?? "") ? "global" : undefined
  if (at?.type === "Identifier") {
    if (isGlobal(context, at)) return GLOBAL_OBJECT.test(at.name) ? "global" : at.name === "console" ? "console" : undefined
    const bound = depth > 0 ? constBinding(context, at) : undefined
    return !bound || bound.defaulted ? undefined : bound.key === undefined ? globalPart(context, bound.init, depth - 1) : part(globalPart(context, bound.init, depth - 1), bound.key)
  }
  if (at?.type === "MemberExpression") return part(globalPart(context, at.object, depth), memberPropName(at))
  const reflect = at?.type === "CallExpression" && at.callee?.type === "MemberExpression" && at.callee.object?.type === "Identifier" && at.callee.object.name === "Reflect" && memberPropName(at.callee) === "get"
  return reflect ? part(globalPart(context, at.arguments[0], depth), extractStaticString(at.arguments[1])) : undefined
}
/** The console reached other than as `console.<method>`, which no-console refuses: through the global object however it is reached, kept under another name, or imported from node:console. */
const consoleRule = {
  meta: { type: "problem" as const, schema: [] },
  create(context: any) {
    const consoleModule = (node: any, source: any) => {
      if (/^(?:node:)?console$/.test(extractStaticString(source) ?? "")) context.report({ node: source, message: CONSOLE_MSG })
    }
    return {
      "Program:exit"(program: any) {
        const global = context.sourceCode.getScope(program)
        const variable = global.set.get("console")
        const reads = (variable && variable.defs.length === 0 ? variable.references : global.through.filter((reference: any) => reference.identifier.name === "console")).map((reference: any) => reference.identifier)
        for (const read of reads) if (!quietConsoleRead(read)) context.report({ node: read, message: CONSOLE_MSG })
      },
      "MemberExpression, CallExpression"(node: any) {
        if (globalPart(context, node) === "console") context.report({ node, message: CONSOLE_MSG })
      },
      VariableDeclarator(node: any) {
        if (node.id?.type !== "ObjectPattern" || globalPart(context, node.init) !== "global") return
        for (const property of node.id.properties) if (property.type === "Property" && (property.computed ? extractStaticString(property.key) : property.key?.name ?? property.key?.value) === "console") context.report({ node: property.key, message: CONSOLE_MSG })
      },
      ImportDeclaration: (node: any) => consoleModule(node, node.source),
      ImportExpression: (node: any) => consoleModule(node, node.source),
    }
  },
}
/** A library outside the stack loaded with `import()`, which no-restricted-imports does not read. */
const stackImport = (context: any, node: any) => {
  const source = extractStaticString(node.source)
  const outside = source === undefined ? undefined : STACK_IMPORT_PATTERNS.find((pattern) => new RegExp(pattern.regex).test(source))
  if (outside) context.report({ node: node.source, message: outside.message })
}

/** The options vibestackConfig gives code/comments and code/effects, which the rules hold to whatever a later config entry passes them. */
interface CodeSettings { commented: Record<string, number>; scheduled: Record<string, number>; uiPackage: string }

/** Whether two ratchet maps allow the same counts for the same files. */
const sameCounts = (a: Record<string, number> = {}, b: Record<string, number> = {}) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([file, count]) => Object.hasOwn(b, file) && b[file] === count)

function createCodePlugin(root: string, settings: CodeSettings) {
  const canonicalRoot = canonicalPath(root)
  const specDir = (() => { try { return loadConfig(canonicalRoot).spec.dir } catch { return "spec" } })()
  const codeDirectives = directivesFor(specDir)
  const withinFunction = (node: AstNode | undefined): boolean =>
    Boolean(node) && (/Function/.test(String(node?.type ?? "")) || withinFunction(node?.parent as AstNode | undefined))
  const documented = (context: any) => {
    const rel = relativePosixPath(canonicalRoot, context.cwd, context.filename)
    return Boolean(settings.uiPackage && rel?.startsWith(`${settings.uiPackage}/src/components/`) && !rel.endsWith(".meta.tsx"))
  }
  const isDocComment = (context: any, comment: any) =>
    documented(context) && comment.type === "Block" && String(comment.value).startsWith("*")
    && !withinFunction(context.sourceCode.getNodeByRangeIndex(comment.range[0]))
  const leftSchema = { type: "object", additionalProperties: { type: "integer", minimum: 1 } }
  const reportOptions = (context: any, node: AstNode, kind: "commented" | "scheduled") => {
    const given = context.options[0] as { jsdoc?: boolean; left?: Record<string, number> } | undefined
    if (!given) return
    const jsdoc = kind === "commented" && Boolean(given.jsdoc) !== documented(context)
    if (!jsdoc && sameCounts(given.left, settings[kind])) return
    context.report({ node, message: `${context.id} takes its options from vibestackConfig's ${kind}${kind === "commented" ? " and uiPackage" : ""}, not from a later config entry: change them there, which only the user may do (${WRITING_REF}).` })
  }
  const reportIfExcess = (context: any, node: AstNode, found: any[], kind: "commented" | "scheduled") => {
    reportOptions(context, node, kind)
    const limits = settings[kind]
    if (!limits || Object.keys(limits).length === 0) {
      for (const problem of found) context.report(problem)
      return
    }
    const rel = relativePosixPath(canonicalRoot, context.cwd, context.filename)
    const allowed = rel && Object.hasOwn(limits, rel) ? limits[rel] : 0
    if (found.length > allowed) {
      for (const problem of found) context.report(problem)
    } else if (rel && allowed > 0 && found.length < allowed) {
      context.report({
        node,
        message: found.length === 0
          ? `Stale ${kind} ratchet (${allowed}) for "${rel}": 0 remain; remove it so the ratchet tightens.`
          : `Stale ${kind} ratchet (${allowed}) for "${rel}": ${found.length} remain; lower it to ${found.length} so the ratchet tightens.`,
      })
    }
  }
  const commentsRule = {
    meta: { type: "problem" as const, schema: [{ type: "object", properties: { jsdoc: { type: "boolean" }, left: leftSchema }, additionalProperties: false }] },
    create(context: any) {
      return {
        Program(node: AstNode) {
          const invalid = context.sourceCode.getAllComments()
            .filter((comment: any) => !(codeDirectives[comment.type] ?? []).some((directive) => directive.test(comment.value)) && !isDocComment(context, comment))
            .map((comment: any) => ({ loc: comment.loc, message: `No code comments: only spec citations and tool directives (${WRITING_REF}).` }))
          reportIfExcess(context, node, invalid, "commented")
        },
      }
    },
  }
  const effectsRule = {
    meta: { type: "problem" as const, schema: [{ type: "object", properties: { left: leftSchema }, additionalProperties: false }] },
    create(context: any) {
      const found: any[] = []
      return mergeVisitors(schedulingVisitors(found), {
        Identifier(node: any) {
          const message = BANNED_SCHEDULING.get(node.name)
          if (!message) return
          const parent = node.parent
          if (parent?.type === "ImportSpecifier" && parent.local === node && parent.imported?.name === node.name) return
          if (parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand && parent.parent?.type === "ObjectExpression") return
          if ((parent?.type === "TSPropertySignature" || parent?.type === "TSMethodSignature") && parent.key === node && !parent.computed) return
          found.push({ node, message })
        },
        "Program:exit": (node: AstNode) => reportIfExcess(context, node, found, "scheduled"),
      })
    },
  }
  const testsRule = {
    meta: { type: "problem" as const, schema: [] },
    create: (context: any) => /(^|[\\/])test[\\/]/.test(relative(root, context.filename)) ? testsVisitors(context, root) : {},
  }
  const secretsRule = { meta: { type: "problem" as const, schema: [] }, create: secretsVisitors }
  const text = (node: any): string | undefined => node?.type === "Literal" && typeof node.value === "string" ? node.value
    : node?.type === "TemplateLiteral" ? node.quasis.map((quasi: any) => quasi.value.cooked ?? "").join("") : undefined
  const hazardsRule = {
    meta: { type: "problem" as const, schema: [] },
    create(context: any) {
      const inTest = /(^|[\\/])test[\\/]/.test(relative(root, context.filename))
      const flow = valueFlow(context)
      const stubMsg = "A stub is left: implement it, or remove what calls it."
      const appSource = /(^|[\\/])apps[\\/][^\\/]+[\\/]src[\\/]/.test(relative(root, context.filename))
      const sql = sqlCheck(context)
      return {
        ImportExpression(node: any) {
          stackImport(context, node)
          if (appSource && /^vibestack\/emulate(?:\/|$)/.test(text(node.source) ?? "")) {
            context.report({ node: node.source, message: `An emulator stands in for a service in tests and the project CLI; an application's src/ talks to the real service (${TESTS_REF}).` })
          }
        },
        CallExpression(node: any) {
          checkWindowOpen(context, flow, node)
          checkPostMessage(context, node)
          if (!inTest && stubbed(context.sourceCode, node)) context.report({ node, message: stubMsg })
          const callee = node.callee
          if (callee?.type !== "MemberExpression" || callee.computed) return
          const [first] = node.arguments ?? []
          sql(node, first)
        },
        ThrowStatement(node: any) {
          if (!inTest && stubbed(context.sourceCode, node)) context.report({ node, message: stubMsg })
        },
        NewExpression(node: any) {
          if (!inTest && stubbed(context.sourceCode, node)) context.report({ node, message: stubMsg })
        },
        MemberExpression(node: any) {
          if (windowEval(context.sourceCode, node)) context.report({ node, message: "eval runs a string as code: call a function instead." })
        },
        TSNonNullExpression(node: any) { if (!inTest) context.report({ node, message: NON_NULL_MESSAGE }) },
        TSAsExpression(node: any) { if (!inTest) reportCast(context, node) },
        TSTypeAssertion(node: any) { if (!inTest) reportCast(context, node) },
        "PropertyDefinition[definite=true], VariableDeclarator[definite=true]"(node: any) { if (!inTest && writtenDefinite(context.sourceCode, node)) context.report({ node, message: DEFINITE_MESSAGE }) },
      }
    },
  }
  return { rules: { comments: commentsRule, effects: effectsRule, tests: testsRule, secrets: secretsRule, hazards: hazardsRule, console: consoleRule } }
}

/** Whether an import names a copy of the machine runtime, under any extension it resolves by: the rules hold every spelling to them. */
const isRuntime = (source: unknown): source is string => typeof source === "string" && /(?:^|\/)_machine(?:\.[cm]?[jt]s)?$/.test(source)
const MACHINE_REF = 'SPEC.md, "Proofs, receipts and senders"'
const SECRETS_REF = 'SPEC.md, "Secrets"'
const BRANDS = new Set(["Accepted", "Proven", "Receipt", "Sender", "Secret"])
/** A type the spec names secret, as its generated module exports it (SPEC.md, "Secrets"). */
const SECRET_TYPE = /^Secret[A-Z0-9_]/
const CHECKS_REF = 'SPEC.md, "Checked values"'
/** The type of the values a spec predicate `valid<Name>` held of, as its generated module exports it. */
const CHECKED_TYPE = /^Valid[A-Z0-9_]/
/** Whether an import is of a generated module, whose `Valid…` types are checks. */
const isGenerated = (source: unknown): boolean => typeof source === "string" && /(?:^|\/)gen\/[^/]+$/.test(source)
/** Where a value goes out as text: a log, a log's or a span's annotation, a defect, or a string made of it. */
const SPOKEN = /^(?:console|Console)\.\w+$|^Effect\.(?:log\w*|annotate\w*|withSpan\w*|makeSpan\w*|useSpan|die\w*)$|^(?:Cause|Exit)\.die\w*$|^String$/
/** The errors the platform prints with their message and cause; an error class of the program's own is a typed failure, as `Effect.fail` is. */
const BUILTIN_ERRORS = /^(?:Error|TypeError|RangeError|SyntaxError|ReferenceError|EvalError|URIError|AggregateError)$/
/** What speaks a value it is handed as a function: a spoken callee, or `Effect.orDie`, which makes a failure a defect. */
const SINKS = new RegExp(`${SPOKEN.source}|^Effect\\.orDie$`)
/** What makes text of a list or a record by its elements: a secret among them goes out with it. */
const TEXT_OF = new Set(["join", "toString", "toLocaleString"])
/** A declassify function that hands what a secret holds to one sink, which its name says: `declassifyToAuthorization`. */
const RELEASE = /^declassifyTo[A-Z0-9_]/
/** The modules that may call one, as `*.auth.*` alone makes a sender. */
const EGRESS = /\.egress\.(?:[cm]?[jt]sx?|vibex?)$/
/** Where released text never goes: a log or a string, a JSON body, an error. */
const UNSAID = /^(?:console|Console)\.\w+$|^Effect\.(?:log|fail|die|annotate)\w*$|^(?:String|JSON\.stringify)$|(?:^|\.)\w*Error$/
/** What passes a value on whole or as part of a larger one, rather than handing it to a function. */
const CARRIES = new Set(["TemplateLiteral", "BinaryExpression", "LogicalExpression", "ConditionalExpression", "ArrayExpression", "ObjectExpression", "Property", "SpreadElement", "MemberExpression", "ChainExpression", "SequenceExpression", "AwaitExpression", "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression"])
const SENDER_PARSERS = new Set(["parseSender", "decodeSender"])
const REQUEST_NAMES = /^(?:req|request|body|payload|params|query|headers|form|input)$/i
const REQUEST_READS = new Set(["json", "formData", "text"])

const packageOfCache = new Map<string, string>()
/** The directory of the package a file is in: the nearest above it with a package.json. */
const packageOf = (file: string): string => {
  const start = dirname(file)
  const cached = packageOfCache.get(start)
  if (cached !== undefined) return cached
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json")) || dir === dirname(dir)) {
      if (packageOfCache.size > 10_000) packageOfCache.clear()
      packageOfCache.set(start, dir)
      return dir
    }
  }
}

function isPackageGenFile(base: string, cwd: string, filename: string): boolean {
  const rel = relativePosixPath(base, cwd, filename)
  if (rel && /^(?:(?:apps|packages)\/[^/]+\/)?gen\//.test(rel)) return true
  if (!filename || filename === "<input>" || filename === "<text>") return false
  const fileAbs = canonicalPath(resolve(cwd, filename))
  const pkgDir = packageOf(fileAbs)
  if (!existsSync(join(pkgDir, "package.json"))) return false
  const pkgRel = toPosix(posix.relative(toPosix(pkgDir), toPosix(fileAbs)))
  return pkgRel.startsWith("gen/")
}

const RUNTIME_BRAND_SYMBOLS = new Set(["Accepted", "Filed", "Receipt", "SignedIn"])
const RUNTIME_SECRET_SYMBOLS = new Set(["Secret"])
const RUNTIME_CHECKED_SYMBOLS = new Set(["Holds"])

function createRuntimeTypeMatcher(
  checker: any,
  symbolNames: ReadonlySet<string>,
): (type: any, maxDepth: number) => boolean {
  const memo = new Map<object, Map<number, boolean>>()
  const visiting = new Set<object>()
  const inspect = (type: any, depth: number): boolean => {
    if (!type || typeof type !== "object") return false
    const cached = memo.get(type)?.get(depth)
    if (cached !== undefined) return cached
    if (visiting.has(type)) return false
    visiting.add(type)
    let found = false
    try {
      if (type.isUnion?.() || type.isIntersection?.()) {
        found = (type.types ?? []).some((member: any) => inspect(member, depth))
      } else {
        const sym = type.getSymbol?.()
        if (sym && symbolNames.has(sym.getName()) && (sym.declarations ?? []).some((d: any) => isRuntime(d.getSourceFile().fileName))) {
          found = true
        } else if ((type.getBaseTypes?.() ?? []).some((base: any) => inspect(base, depth))) {
          found = true
        } else if (depth > 0) {
          for (const property of checker.getPropertiesOfType(type) as any[]) {
            if (inspect(checker.getTypeOfSymbol(property), depth - 1)) { found = true; break }
          }
          if (!found) {
            const numIdx = type.getNumberIndexType?.()
            const strIdx = type.getStringIndexType?.()
            if ((numIdx && inspect(numIdx, depth - 1)) || (strIdx && inspect(strIdx, depth - 1))) found = true
          }
        }
      }
    } finally {
      visiting.delete(type)
    }
    if (found || visiting.size === 0) {
      let byDepth = memo.get(type)
      if (!byDepth) { byDepth = new Map(); memo.set(type, byDepth) }
      byDepth.set(depth, found)
    }
    return found
  }
  return inspect
}

/** What a `!` outside tests is told: it asserts a value is there without looking. */
const NON_NULL_MESSAGE = "A `!` claims the value is there without checking: test for null or undefined and handle it or throw an error that says what was missing, or parse the value into a type that has it."

/** TypeScript's SymbolFlags.Optional, which a field marked `?` or made by Partial carries. */
const OPTIONAL_FIELD = 1 << 24

/** What a `!` on a declaration outside tests is told: it asserts the value is assigned before anything reads it. */
const DEFINITE_MESSAGE = "A `!` on a declaration claims it is assigned before it is read, without checking: assign it where it is declared or in the constructor, or type it with undefined and check it where it is read."

/** Whether a declaration marked definite has the `!` written before its type, as a parser that marks a loop's binding definite, VibeLang's `for try`, does not. */
const writtenDefinite = (sourceCode: any, node: any): boolean => {
  const annotation = node.typeAnnotation ?? node.id?.typeAnnotation
  return annotation !== undefined && annotation !== null && sourceCode.getTokenBefore(annotation)?.value === "!"
}

/** The types a cast compares nothing against: any and unknown. */
const LOOSE_CAST = /^TS(?:Any|Unknown)Keyword$/

/** The value under casts to unknown or any, which pass a value through to a type it does not fit. */
function underLooseCasts(node: any): any {
  let inner = node
  while ((inner?.type === "TSAsExpression" || inner?.type === "TSTypeAssertion") && LOOSE_CAST.test(inner.typeAnnotation?.type ?? "")) inner = inner.expression
  return inner
}

/** The required fields a cast of an object literal hides: those the closest member of the target type needs and the literal lacks. None when the literal fits a member, is empty, or either side is any, unknown or not an object. */
function fieldsCastHides(checker: any, literal: any, target: any, spreads: readonly any[]): string[] {
  if (literal.isUnion?.()) return [...new Set((literal.types as any[]).flatMap((part) => fieldsCastHides(checker, part, target, spreads)))]
  const loose = checker.getAnyType().flags | checker.getUnknownType().flags
  const nullish = checker.getNullType().flags | checker.getUndefinedType().flags
  if ((literal.flags & loose) || spreads.some((spread) => (spread.flags & loose) || spread.isTypeParameter?.())) return []
  const members = (target.isUnion?.() ? target.types : [target]).filter((member: any) => !(member.flags & nullish))
  let fewest: string[] | undefined
  for (const member of members) {
    if ((member.flags & loose) || member.isTypeParameter?.()) return []
    const missing = (checker.getPropertiesOfType(member) as any[])
      .filter((field) => !(field.flags & OPTIONAL_FIELD) && !String(field.escapedName).startsWith("__") && !checker.getPropertyOfType(literal, field.getName()))
      .map((field) => field.getName() as string)
    if (missing.length === 0) return []
    if (!fewest || missing.length < fewest.length) fewest = missing
  }
  return fewest ?? []
}

/** The required fields, by their path from the cast value, that an object literal, the literals of an array or the literals nested in one lack against the type each is cast to. */
function hiddenFields(checker: any, map: any, node: any, target: any, prefix: string, depth: number): string[] {
  const value = underLooseCasts(node)
  const nullish = checker.getNullType().flags | checker.getUndefinedType().flags
  const present = target.isUnion?.() ? (target.types as any[]).filter((member) => !(member.flags & nullish)) : [target]
  const type = present.length === 1 ? present[0] : target
  if (depth > 4) return []
  if (value?.type === "ArrayExpression") {
    const tuple = checker.isTupleType(type)
    if (!tuple && !checker.isArrayType(type)) return []
    const [element] = checker.getTypeArguments(type) as any[]
    return [...new Set((value.elements as any[]).flatMap((item, index) => {
      const of = tuple ? checker.getTypeArguments(type)[index] : element
      return item && of ? hiddenFields(checker, map, item, of, prefix, depth + 1) : []
    }))]
  }
  if (value?.type !== "ObjectExpression" || value.properties.length === 0 || !map.has(value)) return []
  const spreads = value.properties.filter((p: any) => p.type === "SpreadElement" && map.has(p.argument)).map((p: any) => checker.getTypeAtLocation(map.get(p.argument)))
  const missing = fieldsCastHides(checker, checker.getTypeAtLocation(map.get(value)), type, spreads)
  if (missing.length > 0) return missing.map((field) => `${prefix}${field}`)
  return (value.properties as any[]).flatMap((property) => {
    const key = property.type !== "Property" || property.computed ? undefined : property.key.type === "Identifier" ? property.key.name : typeof property.key.value === "string" ? property.key.value : undefined
    const field = key === undefined ? undefined : checker.getPropertyOfType(type, key)
    return field ? hiddenFields(checker, map, property.value, checker.getTypeOfSymbol(field), `${prefix}${key}.`, depth + 1) : []
  })
}

/**
 * Whether a cast drops null or undefined from a value that may hold one, as a `!` does, without a check: the value, less
 * null and undefined, already fits the target. A target that may itself hold undefined, a type parameter left open,
 * passes only when `member` says the value is not a collection read or is one its collection was checked for.
 */
function dropsNullish(checker: any, from: any, target: any, member = false): boolean {
  const loose = checker.getAnyType().flags | checker.getUnknownType().flags
  const nullish = checker.getNullType().flags | checker.getUndefinedType().flags | checker.getVoidType().flags
  const members = (type: any): any[] => type.isUnion?.() ? type.types : [type]
  const open = (member: any) => {
    if (!member.isTypeParameter?.() && !(member.objectType && member.indexType) && !(member.checkType && member.extendsType)) return false
    const constraint = checker.getBaseConstraintOfType(member)
    return !constraint || (constraint.flags & loose) !== 0 || members(constraint).some((part) => part.flags & nullish)
  }
  if ((from.flags & loose) || members(target).some((part) => (part.flags & (loose | nullish)) || (member && open(part)))) return false
  const [absent, present] = [members(from).filter((member) => member.flags & nullish), members(from).filter((member) => !(member.flags & nullish))]
  return absent.length > 0 && present.length > 0 && checker.isTypeAssignableTo(checker.getNonNullableType(from), target)
}

const COLLECTION_READS = new Set(["get", "at", "pop", "shift", "find", "findLast"])

/** The callee of a value that reads one item from a collection, `c.get(k)`, `c.at(i)`, `c.pop()`, `c.shift()`, `c.find(f)` or `c.findLast(f)`. */
function collectionRead(value: any): any {
  const callee = value?.type === "CallExpression" ? value.callee : undefined
  return callee?.type === "MemberExpression" && !callee.computed && COLLECTION_READS.has(callee.property?.name) ? callee : undefined
}

/**
 * Whether a collection read is checked where it is made: `c.get(k)` where `c.has(k)` holds, or `c.pop()`, `c.shift()`,
 * `c.at(0)` or `c.at(-1)` where `c.length` is above zero. It holds on the branch of an `if`, a `?:`, an `&&` or an `||`
 * whose test implies it, in the body of a `while` or `for` whose test does, or after an earlier `if` whose test implies it does not and whose branch leaves with return,
 * throw, continue or break, or fills the collection with `c.set(k, …)` or `c.push(…)`, when no code that runs between takes
 * from that collection: a delete, clear, pop, shift or splice of it or a length set on it, there or in a function called
 * there, and not in a string, a comment or a function only kept for later.
 */
function membershipChecked(sourceCode: any, node: any, value: any): boolean {
  const callee = collectionRead(value)
  const squash = (text: string) => text.replace(/\s+/g, "")
  const [name, args] = [callee?.property.name, (value?.arguments ?? []).map((arg: any) => squash(sourceCode.getText(arg)))]
  const keyed = name === "get" && args.length === 1
  const end = (name === "pop" || name === "shift") && args.length === 0 || name === "at" && (args[0] === "0" || args[0] === "-1")
  if (!keyed && !end) return false
  const object = squash(sourceCode.getText(callee.object))
  const same = (at: any) => squash(sourceCode.getText(at)) === object
  const call = (at: any, method: RegExp) => at?.type === "CallExpression" && at.callee.type === "MemberExpression" && !at.callee.computed && method.test(at.callee.property.name) && same(at.callee.object)
  const length = (at: any) => at?.type === "MemberExpression" && !at.computed && at.property.name === "length" && same(at.object)
  const ZERO: Record<string, [number, boolean]> = { ">": [0, true], "!==": [0, true], "!=": [0, true], ">=": [1, true], "===": [0, false], "==": [0, false], "<": [1, false], "<=": [0, false] }
  const polarity = (test: any): boolean | undefined => {
    if (keyed) return call(test, /^has$/) && test.arguments.length === 1 && squash(sourceCode.getText(test.arguments[0])) === args[0] ? true : undefined
    if (length(test)) return true
    const [bound, above] = test.type === "BinaryExpression" && length(test.left) && test.right.type === "Literal" ? ZERO[test.operator] ?? [] : []
    return bound !== undefined && test.right.value === bound ? above : undefined
  }
  const says = (test: any, outcome: boolean): boolean | undefined => {
    if (test.type === "TSNonNullExpression" || test.type === "TSAsExpression" || test.type === "ChainExpression") return says(test.expression, outcome)
    if (test.type === "UnaryExpression" && test.operator === "!") return says(test.argument, !outcome)
    if (test.type === "LogicalExpression" && (test.operator === "&&" || test.operator === "||")) {
      const [left, right] = [says(test.left, outcome), says(test.right, outcome)]
      return outcome === (test.operator === "&&") ? left ?? right : left === right ? left : undefined
    }
    const literal = test.type === "BinaryExpression" && /^[!=]==?$/.test(test.operator) ? [test.left, test.right].findIndex((side) => side.type === "Literal" && typeof side.value === "boolean") : -1
    if (literal >= 0) {
      const [side, other] = literal === 0 ? [test.left, test.right] : [test.right, test.left]
      return says(other, outcome === test.operator.startsWith("=") ? side.value : !side.value)
    }
    const at = polarity(test)
    return at === undefined ? undefined : outcome === at
  }
  const takes = (from: number) => {
    const to = node.range[0], methods = keyed ? /^(?:delete|clear)$/ : /^(?:pop|shift|splice)$/
    const inside = (at: any) => at && typeof at.type === "string" && at.range[1] > from && at.range[0] < to
    const children = (at: any): any[] => (sourceCode.visitorKeys[at.type] ?? []).flatMap((key: string) => [at[key]].flat()).filter(inside)
    const called = new Set<string>()
    const collect = (at: any): void => { if (at.type === "CallExpression" && at.callee.type === "Identifier" && at.range[0] >= from) called.add(at.callee.name); children(at).forEach(collect) }
    collect(sourceCode.ast)
    const runs = (fn: any) => fn.range[0] < from || ((fn.parent?.type === "CallExpression" || fn.parent?.type === "NewExpression") && (fn.parent.callee === fn || fn.parent.arguments.includes(fn)))
      || called.has(fn.id?.name ?? (fn.parent?.type === "VariableDeclarator" && fn.parent.init === fn ? fn.parent.id.name : ""))
    const visit = (at: any): boolean => {
      if (/^(?:Arrow)?Function(?:Expression|Declaration)$/.test(at.type) && !runs(at)) return false
      if (at.range[0] >= from && (call(at, methods) || (!keyed && (at.type === "AssignmentExpression" ? length(at.left) : at.type === "UpdateExpression" && length(at.argument))))) return true
      return children(at).some(visit)
    }
    return visit(sourceCode.ast)
  }
  const fills = (statement: any): boolean => statement?.type === "BlockStatement" ? statement.body.some(fills)
    : statement?.type === "ExpressionStatement" && (keyed ? call(statement.expression, /^set$/) && squash(sourceCode.getText(statement.expression.arguments[0] ?? statement)) === args[0] : call(statement.expression, /^(?:push|unshift)$/) && statement.expression.arguments.length > 0)
  const leaves = (statement: any): boolean => /^(?:Return|Throw|Continue|Break)Statement$/.test(statement?.type ?? "") || (statement?.type === "BlockStatement" && leaves(statement.body.at(-1)))
  for (let at = node, parent = node.parent; parent; at = parent, parent = parent.parent) {
    const loop = (parent.type === "WhileStatement" || parent.type === "ForStatement") && at === parent.body
    const test = loop ? parent.test : parent.type === "IfStatement" || parent.type === "ConditionalExpression" ? parent.test : parent.type === "LogicalExpression" && at === parent.right ? parent.left : undefined
    const outcome = loop ? true : parent.type === "LogicalExpression" ? { "&&": true, "||": false }[parent.operator as string] : at === parent.consequent ? true : at === parent.alternate ? false : undefined
    if (test && test !== at && outcome !== undefined && says(test, outcome) === true && !takes(test.range[1])) return true
    if (/^(?:Arrow)?Function(?:Expression|Declaration)$/.test(parent.type)) return false
    const body = parent.type === "BlockStatement" || parent.type === "Program" ? parent.body : parent.type === "SwitchCase" ? parent.consequent : undefined
    if (body?.slice(0, body.indexOf(at)).some((statement: any) => statement.type === "IfStatement" && says(statement.test, false) === true && (leaves(statement.consequent) || fills(statement.consequent)) && !takes(statement.range[1]))) return true
  }
  return false
}

/** Whether a value cast inside a callback was checked by a condition around the callback: `if (x !== undefined) run(() => x as T)`. */
function checkedOutside(sourceCode: any, node: any, value: any): boolean {
  const text = sourceCode.getText(value)
  const mentions = new RegExp(`(?:^|[^\\w$.])${text.replace(/[$()*+.?[\\\]^{|}]/g, "\\$&")}(?![\\w$])`)
  let inner = false
  for (let at = node.parent; at; at = at.parent) {
    if (/^(?:Arrow)?Function(?:Expression|Declaration)$/.test(at.type)) { if (inner && at.type === "FunctionDeclaration") return false; inner = true; continue }
    if (!inner) continue
    const test = at.type === "IfStatement" || at.type === "ConditionalExpression" ? at.test : at.type === "LogicalExpression" && at.operator === "&&" ? at.left : undefined
    if (test && mentions.test(sourceCode.getText(test))) return true
  }
  return false
}

/** Reports a cast that hides what a value lacks: null or undefined it may hold, dropped without a check, or a required field an object literal does not have. A cast to a proof, a checked value or a secret is machine/casts' to answer. */
function reportCast(context: any, node: any): void {
  const services = context.sourceCode.parserServices
  const checker = services?.program?.getTypeChecker()
  const map = services?.esTreeNodeToTSNodeMap
  const target = node.typeAnnotation
  if (!checker || !map?.has(target) || LOOSE_CAST.test(target.type)) return
  const written = context.sourceCode.getText(target)
  if (written === "const") return
  const value = underLooseCasts(node.expression)
  const targetType = checker.getTypeFromTypeNode(map.get(target))
  const from = map.has(value) ? checker.getTypeAtLocation(map.get(value)) : undefined
  if (from && dropsNullish(checker, from, targetType, !collectionRead(value) || membershipChecked(context.sourceCode, node, value))) {
    const remedy = checkedOutside(context.sourceCode, node, value)
      ? "the check around the callback does not reach into it, since what it checked may change before the callback runs: copy the checked value into a const before the callback and use that"
      : dropsNullish(checker, from, targetType, true)
        ? "test for null or undefined and handle it or throw an error that says what was missing, or parse the value into a type that has it"
        : "the type parameter may itself hold undefined, so check the collection rather than the value: read it where has() or a length above zero holds, or after an if that returns, continues or fills it when they do not"
    context.report({ node, message: `This cast to ${written} claims the value is there without checking: ${remedy}.` })
    return
  }
  if (/\bSecret[A-Z0-9_]/.test(written) || [RUNTIME_BRAND_SYMBOLS, RUNTIME_CHECKED_SYMBOLS, RUNTIME_SECRET_SYMBOLS].some((symbols) => createRuntimeTypeMatcher(checker, symbols)(targetType, 3))) return
  if (map.has(value) && checker.isTypeAssignableTo(checker.getTypeAtLocation(map.get(value)), targetType)) return
  const missing = hiddenFields(checker, map, value, targetType, "", 0)
  if (missing.length === 0) return
  const named = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}`
  context.report({ node, message: `This cast to ${written} hides that the object has no ${named}: give it ${missing.length === 1 ? "that field" : "those fields"}, so the compiler checks the value whole.` })
}

function isRequireRuntime(node: any): boolean {
  return node?.type === "CallExpression"
    && !node.optional
    && node.callee?.type === "Identifier"
    && node.callee.name === "require"
    && isRuntime(extractStaticString(node.arguments?.[0]))
}

const runtimeImportNamed = (node: any, name: string) => isRuntime(node.source?.value)
  && (node.specifiers ?? []).find((specifier: any) => specifier.type === "ImportSpecifier" && (specifier.imported?.name ?? specifier.imported?.value) === name)

const runtimeImportNamespaces = (node: any): string[] => isRuntime(node.source?.value)
  ? (node.specifiers ?? []).filter((specifier: any) => specifier.type === "ImportNamespaceSpecifier").map((specifier: any) => specifier.local.name as string)
  : []

function createMachineOnlyRule(
  canonicalRoot: string | undefined,
  what: string,
  where: (base: string, cwd: string, filename: string) => boolean,
  message: string,
) {
  return {
    meta: { type: "problem" as const, schema: [] },
    create(context: any) {
      const base = canonicalRoot ?? canonicalPath(context.cwd)
      if (where(base, context.cwd, context.filename)) return {}
      const spaces = new Set<string>()
      return {
        ImportDeclaration(node: any) {
          const named = runtimeImportNamed(node, what)
          if (named) context.report({ node: named, message })
          for (const name of runtimeImportNamespaces(node)) spaces.add(name)
        },
        ExportNamedDeclaration(node: any) {
          if (!isRuntime(node.source?.value)) return
          for (const specifier of node.specifiers ?? []) if (specifier.type === "ExportSpecifier" && (specifier.local?.name ?? specifier.local?.value) === what) context.report({ node: specifier, message })
        },
        ExportAllDeclaration(node: any) {
          if (isRuntime(node.source?.value)) context.report({ node, message })
        },
        ImportExpression(node: any) {
          if (isRuntime(extractStaticString(node.source))) context.report({ node, message })
        },
        CallExpression(node: any) {
          if (isRequireRuntime(node)) context.report({ node, message })
        },
        VariableDeclarator(node: any) {
          if (node.init?.type !== "Identifier" || !spaces.has(node.init.name)) return
          if (node.id?.type === "Identifier") { spaces.add(node.id.name); return }
          if (node.id?.type !== "ObjectPattern") return
          for (const prop of node.id.properties ?? []) {
            const key = prop.type === "Property" ? (prop.computed ? (prop.key?.type === "Literal" ? String(prop.key.value) : undefined) : prop.key?.name) : undefined
            if (key === what) context.report({ node: prop, message })
          }
        },
        MemberExpression(node: any) {
          if (node.object?.type === "Identifier" && spaces.has(node.object.name) && memberPropName(node) === what) context.report({ node, message })
        },
      }
    },
  }
}

/** What a name imported from Effect or node:console is called where it comes from: `import { log } from "effect/Effect"` makes `log` Effect.log, `import * as C from "node:console"` makes `C` console. */
const importedName = (def: any): string | undefined => {
  const source = def?.type === "ImportBinding" ? def.parent?.source?.value : undefined
  const module = source === "effect" ? "" : /^(?:node:)?console$/.test(source ?? "") ? "console" : /^effect\/(\w+)$/.exec(source ?? "")?.[1]
  if (module === undefined) return undefined
  const imported = def.node.type === "ImportSpecifier" ? def.node.imported?.name ?? def.node.imported?.value : undefined
  return imported === undefined ? module || undefined : module ? `${module}.${imported}` : imported
}
/** What a callee or a value is called where it comes from, through `const` aliases, destructuring and imports and without a leading globalThis, window or self: `const { log } = console` makes `log` console.log. */
const dottedName = (context: any, node: any, seen = new Set<unknown>()): string | undefined => {
  const at = bare(node)
  if (at?.type === "Identifier") {
    const def = variableOf(context.sourceCode, at)?.defs[0]
    const imported = importedName(def)
    if (imported) return imported
    const declarator = def?.type === "Variable" && def.node.parent?.kind === "const" && def.node.init && !seen.has(def.node) ? def.node : undefined
    if (!declarator) return at.name
    seen.add(declarator)
    if (declarator.id === def.name) return /^(?:Identifier|MemberExpression|ChainExpression)$/.test(declarator.init.type) ? dottedName(context, declarator.init, seen) : at.name
    const bound = constBinding(context, at)
    const object = bound?.key !== undefined && !bound.defaulted ? dottedName(context, bound.init, seen) : undefined
    return object ? (/^(?:globalThis|window|self)$/.test(object) ? bound!.key : `${object}.${bound!.key}`) : at.name
  }
  const object = at?.type === "MemberExpression" ? dottedName(context, at.object, seen) : undefined
  const property = object && memberPropName(at)
  return property && (/^(?:globalThis|window|self)$/.test(object) ? property : `${object}.${property}`)
}
/** Whether a callee speaks what it is given: a log, an annotation, a defect, String, or an error the platform prints, called with or without `new`. */
const speaks = (context: any, callee: any): boolean => {
  const name = dottedName(context, callee) ?? ""
  const at = bare(callee)
  return SPOKEN.test(name) || (BUILTIN_ERRORS.test(name) && (at?.type !== "Identifier" || at.name !== name || isGlobal(context, at)))
}
/** What a generated module declares: its secret types, and the fields of each of its interfaces with the type each is written with. */
type GenModule = { names: Set<string>; fields: Map<string, Map<string, string>> }
const genModuleCache = new Map<string, { mtime: number; module: GenModule }>()
/** The fields of a one-line interface body, `name: SecretName; sent: number`, split where no bracket is open. */
const fieldsOf = (body: string): Map<string, string> => {
  const fields = new Map<string, string>()
  let depth = 0
  let start = 0
  for (let i = 0; i <= body.length; i++) {
    const c = body[i]
    if (c === "{" || c === "(" || c === "[" || c === "<") depth++
    else if (c === "}" || c === ")" || c === "]" || c === ">") depth--
    else if ((c === ";" && depth === 0) || i === body.length) {
      const field = /^\s*(?:readonly\s+)?(\w+)\??\s*:\s*([\s\S]*?)\s*$/.exec(body.slice(start, i))
      if (field) fields.set(field[1]!, field[2]!)
      start = i + 1
    }
  }
  return fields
}
/** What the generated module a file imports declares, read from its gen/<name>.ts; nothing when that cannot be read. */
const genModule = (file: string, source: string): GenModule | undefined => {
  const target = `${resolve(dirname(file), source).replace(/\.effect\.vibe$|\.[cm]?[jt]s$|\.vibe$/, "")}.ts`
  try {
    const mtime = statSync(target).mtimeMs
    const cached = genModuleCache.get(target)
    if (cached?.mtime === mtime) return cached.module
    const text = readFileSync(target, "utf8")
    const names = new Set([...text.matchAll(/^export type (\w+) = Secret</gm)].map((match) => match[1]!))
    const fields = new Map([...text.matchAll(/^export interface (\w+) \{(.*)\}\s*$/gm)].map((match) => [match[1]!, fieldsOf(match[2]!)] as const))
    const module = { names, fields }
    genModuleCache.set(target, { mtime, module })
    return module
  } catch {
    return undefined
  }
}
/** Generic types whose arguments a value of them holds, so that one of secrets is spoken with them. */
const HOLDERS = /^(?:Array|ReadonlyArray|Set|ReadonlySet|Map|ReadonlyMap|Record|Readonly|Partial|Required|Option|NonEmptyArray|NonEmptyReadonlyArray)$/
/** Generic types whose first argument is each of their elements, and those that are the type they are given. */
const LISTS = /^(?:Array|ReadonlyArray|Set|ReadonlySet|NonEmptyArray|NonEmptyReadonlyArray)$/
const SAME_SHAPE = /^(?:Readonly|Partial|Required)$/
/** What a step of a pipe does to the value it is given: `Effect.orDie`, a tap, a retry or a span leave it as it was. */
const KEEPS_VALUE = /^Effect\.(?:orDie\w*|tap\w*|retry\w*|withSpan|withLogSpan|mapError|ensuring|timeout)$/
/** The path of keys a part of a value is read by: a property's name, an element's index, or `...` for what a rest takes. */
type KeyPath = (string | number)[]
/** Where a name in a pattern is bound: the type written on it or on the pattern it is in, or, without one, the outermost pattern; and the keys it is read by from there. */
const boundIn = (name: any): { type?: any; top: any; path: KeyPath } => {
  const path: KeyPath = []
  let at = name
  for (;;) {
    if (at.typeAnnotation) return { type: at.typeAnnotation, top: at, path }
    const parent = at.parent
    if (parent?.type === "AssignmentPattern" && parent.left === at) at = parent
    else if (parent?.type === "RestElement") {
      if (parent.parent?.type === "ObjectPattern" || parent.parent?.type === "ArrayPattern") path.unshift("...")
      at = parent
    } else if (parent?.type === "Property" && parent.value === at && parent.parent?.type === "ObjectPattern") {
      const key = parent.computed ? extractStaticString(parent.key) : parent.key?.name ?? parent.key?.value
      if (key === undefined) return { top: at, path: ["?"] }
      path.unshift(String(key))
      at = parent.parent
    } else if (parent?.type === "ArrayPattern") {
      path.unshift(parent.elements.indexOf(at))
      at = parent
    } else return { top: at, path }
  }
}
/**
 * Where a file has no types, as a `.vibe` file has not, what holds a secret by what it says: a name declared with a
 * type its generated module declares secret, or a part of one read by its field or its index, a field of a state its
 * generated module declares with one, a name bound to one by a declaration never assigned again, a value decoded
 * through `Schemas.Secret…`, and a list or a record of one.
 */
const syntacticSecrets = (context: any) => {
  const imports = new Map<string, { module: GenModule | undefined; name: string }>()
  const spaces = new Map<string, GenModule | undefined>()
  const schemas = new Map<string, GenModule | undefined>()
  const aliases = new Map<string, any>()
  const interfaces = new Map<string, any>()
  const secret = (module: GenModule | undefined, name: string | undefined) => name !== undefined && (module ? module.names.has(name) : SECRET_TYPE.test(name))
  const genText = (module: GenModule, text: string, path: KeyPath, depth: number): boolean => {
    const list = /^(?:readonly\s+)?(\w+)\[\]$/.exec(text) ?? /^(?:Readonly)?Array<(\w+)>$/.exec(text)
    if (list) return path.length === 0 || typeof path[0] === "number" ? genText(module, list[1]!, path.slice(1), depth) : path[0] === "..." && genText(module, text, path.slice(1), depth)
    if (/^\w+$/.test(text)) return genAt(module, text, path, depth)
    return path.length === 0 && [...module.names, ...module.fields.keys()].some((name) => new RegExp(`\\b${name}\\b`).test(text) && genAt(module, name, [], depth))
  }
  const genAt = (module: GenModule | undefined, name: string, path: KeyPath, depth = 4): boolean => {
    if (secret(module, name)) return path.length === 0
    const fields = module?.fields.get(name)
    if (!fields || depth <= 0) return false
    if (path.length === 0) return [...fields.values()].some((text) => genText(module!, text, [], depth - 1))
    const text = typeof path[0] === "string" ? fields.get(path[0]) : undefined
    return path[0] === "..." ? genAt(module, name, path.slice(1), depth) : text !== undefined && genText(module!, text, path.slice(1), depth - 1)
  }
  const members = (list: any[], path: KeyPath, depth: number): boolean => {
    if (path.length === 0) return list.some((member) => member.type === "TSPropertySignature" && secretAt(member.typeAnnotation, [], depth))
    if (path[0] === "...") return members(list, path.slice(1), depth)
    const member = list.find((m) => m.type === "TSPropertySignature" && (m.key?.name ?? m.key?.value) === path[0])
    return Boolean(member) && secretAt(member.typeAnnotation, path.slice(1), depth)
  }
  const element = (type: any, path: KeyPath, depth: number): boolean => path.length === 0 || typeof path[0] === "number" ? secretAt(type, path.slice(1), depth) : false
  const secretAt = (type: any, path: KeyPath, depth = 4): boolean => {
    if (depth < 0) return false
    switch (type?.type) {
      case "TSTypeAnnotation": case "TSTypeOperator": case "TSOptionalType": case "TSNamedTupleMember": return secretAt(type.typeAnnotation ?? type.elementType, path, depth)
      case "TSRestType": return secretAt(type.typeAnnotation, path[0] === "..." ? path.slice(1) : path, depth)
      case "TSUnionType": case "TSIntersectionType": return type.types.some((member: any) => secretAt(member, path, depth))
      case "TSArrayType": return path[0] === "..." ? secretAt(type, path.slice(1), depth) : element(type.elementType, path, depth)
      case "TSTupleType": {
        if (path.length === 0 || path[0] === "...") return type.elementTypes.some((member: any) => secretAt(member, path.slice(1), depth))
        const at = typeof path[0] === "number" ? type.elementTypes[path[0]] ?? type.elementTypes.at(-1) : undefined
        return Boolean(at) && secretAt(at?.type === "TSRestType" ? at.typeAnnotation : at, at?.type === "TSRestType" ? path : path.slice(1), depth)
      }
      case "TSTypeLiteral": return members(type.members, path, depth)
      case "TSTypeReference": {
        const name = type.typeName
        const args = (type.typeArguments ?? type.typeParameters)?.params ?? []
        if (name?.type === "TSQualifiedName" && name.left?.type === "Identifier" && spaces.has(name.left.name)) return genAt(spaces.get(name.left.name), name.right?.name, path)
        const local = name?.type === "Identifier" ? name.name : undefined
        if (local !== undefined && imports.has(local)) return genAt(imports.get(local)!.module, imports.get(local)!.name, path)
        if (local !== undefined && aliases.has(local)) return secretAt(aliases.get(local), path, depth - 1)
        if (local !== undefined && interfaces.has(local)) return members(interfaces.get(local), path, depth - 1)
        const last = name?.type === "TSQualifiedName" ? name.right?.name : local
        if (!HOLDERS.test(last ?? "")) return false
        if (path.length === 0) return args.some((arg: any) => secretAt(arg, [], depth))
        if (SAME_SHAPE.test(last)) return secretAt(args[0], path, depth)
        if (LISTS.test(last)) return path[0] === "..." ? secretAt(type, path.slice(1), depth) : element(args[0], path, depth)
        return last === "Record" && typeof path[0] === "string" && secretAt(args[1], path.slice(1), depth)
      }
      default: return false
    }
  }
  const schemaOf = (node: any): boolean => {
    if (node?.type !== "MemberExpression") return false
    const object = node.object
    if (object?.type === "Identifier" && schemas.has(object.name)) return secret(schemas.get(object.name), memberPropName(node))
    return object?.type === "MemberExpression" && memberPropName(object) === "Schemas" && object.object?.type === "Identifier" && spaces.has(object.object.name) && secret(spaces.get(object.object.name), memberPropName(node))
  }
  const decoder = (call: any): boolean => call?.type === "CallExpression" && call.callee?.type === "MemberExpression" && /^(?:decode|validate)/.test(memberPropName(call.callee) ?? "") && schemaOf(call.arguments?.[0])
  const unwrapped = (node: any): any => node?.type === "AwaitExpression" || (node?.type === "YieldExpression" && node.delegate) ? unwrapped(node.argument)
    : node?.type === "ChainExpression" || node?.type === "TSNonNullExpression" ? unwrapped(node.expression) : node
  const decoded = (init: any, depth = 3): boolean => {
    const at = bare(unwrapped(init))
    if (at?.type !== "CallExpression" || depth <= 0) return false
    const callee = bare(at.callee)
    const keeps = (stage: any) => KEEPS_VALUE.test(dottedName(context, stage?.type === "CallExpression" ? stage.callee : stage) ?? "")
    if (callee?.type === "MemberExpression" && memberPropName(callee) === "pipe") return at.arguments.every(keeps) && decoded(callee.object, depth - 1)
    if (KEEPS_VALUE.test(dottedName(context, callee) ?? "")) return decoded(at.arguments[0], depth - 1)
    const inner = callee?.type === "CallExpression" ? callee : at
    if (decoder(inner)) return inner !== at || at.arguments.length > 1
    const bound = callee?.type === "Identifier" ? constBinding(context, callee) : undefined
    return bound?.key === undefined && decoder(bare(bound?.init))
  }
  const valueAt = (node: any, path: KeyPath, depth: number): boolean => {
    const at = unwrapped(node)
    switch (at?.type) {
      case "Identifier": {
        const variable = variableOf(context.sourceCode, at)
        const def = variable?.defs[0]
        if (!def || (def.type !== "Parameter" && def.type !== "Variable")) return false
        const bound = boundIn(def.name)
        const full = [...bound.path, ...path]
        if (bound.type) return secretAt(bound.type, full)
        const declarator = def.type === "Variable" && def.node.id === bound.top ? def.node : undefined
        if (!declarator?.init || depth <= 0 || full.includes("?")) return false
        if (def.parent?.kind !== "const" && variable.references.some((reference: any) => reference.isWrite() && !reference.init)) return false
        return (full.length === 0 && decoded(declarator.init)) || valueAt(declarator.init, full, depth - 1)
      }
      case "MemberExpression": {
        const key = at.computed ? (at.property?.type === "Literal" && typeof at.property.value === "number" ? at.property.value : extractStaticString(at.property)) : at.property?.name
        return key !== undefined && valueAt(at.object, [key, ...path], depth)
      }
      case "ArrayExpression":
        return path.length === 0 ? at.elements.some((item: any) => valueAt(item, [], depth)) : typeof path[0] === "number" && valueAt(at.elements[path[0]], path.slice(1), depth)
      case "ObjectExpression": return at.properties.some((property: any) => property.type === "SpreadElement" ? valueAt(property.argument, path, depth)
        : path.length === 0 ? valueAt(property.value, [], depth) : (property.computed ? extractStaticString(property.key) : property.key?.name ?? property.key?.value) === path[0] && valueAt(property.value, path.slice(1), depth))
      case "Property": return valueAt(at.value, path, depth)
      case "SpreadElement": return valueAt(at.argument, path, depth)
      case "ConditionalExpression": return valueAt(at.consequent, path, depth) || valueAt(at.alternate, path, depth)
      case "LogicalExpression": return valueAt(at.left, path, depth) || valueAt(at.right, path, depth)
      default: return false
    }
  }
  const holds = (node: any): boolean => valueAt(node, [], 3)
  const holdsAt = (node: any, path: KeyPath): boolean => valueAt(node, path, 3)
  const declare = (node: any) => {
    const declared = node?.type === "ExportNamedDeclaration" ? node.declaration : node
    if (declared?.type === "TSTypeAliasDeclaration") aliases.set(declared.id.name, declared.typeAnnotation)
    if (declared?.type === "TSInterfaceDeclaration") interfaces.set(declared.id.name, declared.body.body)
    if (declared?.type !== "ImportDeclaration" || !isGenerated(declared.source?.value)) return
    const module = genModule(context.filename, declared.source.value)
    for (const specifier of declared.specifiers ?? []) {
      const imported = specifier.imported?.name ?? specifier.imported?.value
      if (specifier.type === "ImportNamespaceSpecifier") spaces.set(specifier.local.name, module)
      else if (specifier.type === "ImportSpecifier" && imported === "Schemas") schemas.set(specifier.local.name, module)
      else if (specifier.type === "ImportSpecifier") imports.set(specifier.local.name, { module, name: imported })
    }
  }
  const visitors: Visitors = {
    Program(node) {
      for (const statement of node.body ?? []) declare(statement)
    },
  }
  return { holds, holdsAt, visitors }
}

/** The type arguments of a generic type, `[A, E, R]` of an `Effect<A, E, R>`; none of another type. */
const typeArgumentsOf = (checker: any, type: any): any[] => checker.getTypeArguments && type?.objectFlags & 4 ? [...checker.getTypeArguments(type)] : []
/** The types of the parameters of the functions a contextual type allows, as `sink` sees them. */
const parameterTypes = (checker: any, type: any, at: any): any[] => (type ? (type.isUnion?.() ? type.types : [type]) : [])
  .flatMap((member: any) => checker.getSignaturesOfType(checker.getNonNullableType(member), 0))
  .flatMap((signature: any) => signature.parameters.map((parameter: any) => checker.getTypeOfSymbolAtLocation(parameter, at)))
/** Whether a call is a stage of a pipe, `x.pipe(stage)` or `pipe(x, stage)`. */
const pipeStage = (call: any): boolean => {
  const pipe = call.parent
  return pipe?.type === "CallExpression" && pipe.arguments.includes(call) && /^(?:pipe|.*\.pipe)$/.test(pipe.callee?.type === "Identifier" ? pipe.callee.name : `.${memberPropName(pipe.callee) ?? ""}`)
}
/**
 * Whether a function given as a value, a log or String, is called with a secret: what the call it is given to passes it, or,
 * in a pipe, the value that flows into its stage, the `A` of an `Effect<A, E, R>` and never the failure or the services it needs.
 * `Effect.orDie` speaks the failure, the `E`, as a defect.
 */
const sinkTakesSecret = (checker: any, services: any, secretIn: (type: any, depth: number) => boolean, call: any, sink: any, name: string): boolean => {
  const at = services.esTreeNodeToTSNodeMap.get(sink)
  const given = parameterTypes(checker, checker.getContextualType(at), at)
  if (name === "Effect.orDie") return given.some((type: any) => secretIn(typeArgumentsOf(checker, type)[1], 3))
  if (given.some((type: any) => secretIn(type, 3))) return true
  if (!pipeStage(call) || !given.every((type: any) => type.flags & 3)) return false
  return parameterTypes(checker, checker.getContextualType(services.esTreeNodeToTSNodeMap.get(call)), at)
    .flatMap((type: any) => [type, ...typeArgumentsOf(checker, type).slice(0, 1)])
    .some((type: any) => secretIn(type, 3))
}

/**
 * What only the types cannot hold the machine runtime to, which each package imports from its own gen/_machine.ts
 * (units.ts). A proof is made by generated code alone, and a sender by a module named `*.auth.*` alone; neither a
 * proof, a receipt nor a sender is asserted with `as`; `parseSender`, which reads the sender a stored log recorded,
 * is never given what a request carried; what a `declassifyTo<Sink>` function releases is named in a module named
 * `*.egress.*` alone, and goes there into its sink alone; and a package imports no other package's copy, whose proofs
 * and senders its own would not accept.
 */
function createMachinePlugin(root?: string) {
  const canonicalRoot = root ? canonicalPath(root) : undefined
  const within = (node: any, visit: (inner: any) => boolean): boolean => {
    if (!node || typeof node.type !== "string") return false
    if (visit(node)) return true
    return Object.entries(node).some(([key, value]) => key !== "parent" && (Array.isArray(value) ? value.some((item) => within(item, visit)) : within(value, visit)))
  }
  const proofsRule = createMachineOnlyRule(canonicalRoot, "prove", (base, cwd, filename) => isPackageGenFile(base, cwd, filename), `Only generated code makes a proof: send or apply returns one for the event it accepted (${MACHINE_REF}).`)
  const sendersRule = createMachineOnlyRule(canonicalRoot, "authenticated", (base, cwd, filename) => {
    const file = relativePosixPath(base, cwd, filename) ?? toPosix(filename).split("/").pop()!
    return /(?:^|\/)auth\.[cm]?[jt]sx?$|(?:^|\/)auth\.vibex?$|\.auth\.[cm]?[jt]sx?$|\.auth\.vibex?$/.test(file)
  }, `Only the host's sign-in makes a sender: call authenticated in a module named auth.ts, auth.vibe, *.auth.ts or *.auth.vibe (${MACHINE_REF}).`)
  const castsRule = {
    meta: { type: "problem" as const, schema: [] },
    create(context: any) {
      const brands = new Set<string>()
      const spaces = new Set<string>()
      const branded = (type: any) => within(type, (inner) =>
        (inner.type === "TSTypeReference" && inner.typeName?.type === "Identifier" && brands.has(inner.typeName.name))
        || (inner.type === "TSQualifiedName" && inner.left?.type === "Identifier" && spaces.has(inner.left.name) && BRANDS.has(inner.right?.name)))
      const secretNames = new Set<string>()
      const secretType = (type: any) => within(type, (inner) =>
        (inner.type === "TSTypeReference" && inner.typeName?.type === "Identifier" && (SECRET_TYPE.test(inner.typeName.name) || secretNames.has(inner.typeName.name)))
        || (inner.type === "TSQualifiedName" && SECRET_TYPE.test(inner.right?.name ?? "")))
      const services = context.sourceCode.parserServices
      const checker = services?.program?.getTypeChecker()
      const secretIn = checker ? createRuntimeTypeMatcher(checker, RUNTIME_SECRET_SYMBOLS) : undefined
      const checkedIn = checker ? createRuntimeTypeMatcher(checker, RUNTIME_CHECKED_SYMBOLS) : undefined
      const brandedIn = checker ? createRuntimeTypeMatcher(checker, RUNTIME_BRAND_SYMBOLS) : undefined
      const typed = (node: any) => Boolean(checker && services.esTreeNodeToTSNodeMap?.has(node))
      const syntax = checker ? undefined : syntacticSecrets(context)
      const holds = (node: any) => syntax ? syntax.holds(node) : Boolean(secretIn && typed(node) && secretIn(checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(node)), 3))
      const keptSecret = (type: any, keys: Set<string>, depth: number): boolean => {
        if (!type || depth > 3) return false
        if (secretIn?.(type, 0)) return true
        return (type.isUnion?.() || type.isIntersection?.() ? type.types as any[] : [type]).some((part) => keptSecret(part.getNumberIndexType?.(), keys, depth + 1)
          || [...keys].some((key) => { const property = checker.getPropertyOfType(part, key); return keptSecret(property ? checker.getTypeOfSymbol(property) : part.getStringIndexType?.(), keys, depth + 1) }))
      }
      const literalKeys = (replacer: any): string[] | undefined => {
        if (replacer?.type === "ArrayExpression") {
          const keys = (replacer.elements as any[]).map((element) => element?.type === "Literal" && (typeof element.value === "string" || typeof element.value === "number") ? [String(element.value)] : element?.type === "SpreadElement" ? literalKeys(element.argument) : undefined)
          return keys.every(Boolean) ? keys.flat() as string[] : undefined
        }
        if (typed(replacer)) {
          const type = checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(replacer))
          const elements: any[] | undefined = checker.isTupleType(type) ? checker.getTypeArguments(type) : checker.isArrayType(type) ? checker.getTypeArguments(type).slice(0, 1) : undefined
          const parts = elements?.flatMap((element) => element.isUnion?.() ? element.types : [element])
          return parts?.every((part) => part.isStringLiteral?.() || part.isNumberLiteral?.()) ? parts.map((part) => String(part.value)) : undefined
        }
        const bound = replacer?.type === "Identifier" ? constBinding(context, replacer) : undefined
        const fixed = bound?.key === undefined && bound?.init ? bound.init : replacer
        return fixed?.type === "TSAsExpression" && fixed.typeAnnotation?.typeName?.name === "const" && fixed.expression?.type === "ArrayExpression" ? literalKeys(fixed.expression) : undefined
      }
      const leftOut = (value: any, replacer: any) => {
        const listed = literalKeys(replacer)
        if (!listed) return false
        const keys = new Set<string>(listed)
        return typed(value) ? !keptSecret(checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(value)), keys, 0)
          : ![...keys].some((key) => SECRET_KEY.test(key) || syntax?.holdsAt(value, [key]) || syntax?.holdsAt(value, [0, key]))
      }
      const heard = (node: any) => holds(node) || (node?.type === "CallExpression" && dottedName(context, node.callee) === "JSON.stringify" && node.arguments.length > 0 && holds(node.arguments[0]) && !leftOut(node.arguments[0], node.arguments[1]))
      const holdsType = (type: any) => Boolean(secretIn && typed(type) && secretIn(checker.getTypeFromTypeNode(services.esTreeNodeToTSNodeMap.get(type)), 3))
      const brandedTo = (type: any) => branded(type) || Boolean(brandedIn && typed(type) && brandedIn(checker.getTypeFromTypeNode(services.esTreeNodeToTSNodeMap.get(type)), 3))
      const checkNames = new Set<string>()
      const checkSpaces = new Set<string>()
      const checkType = (type: any) => within(type, (inner) =>
        (inner.type === "TSTypeReference" && inner.typeName?.type === "Identifier" && checkNames.has(inner.typeName.name))
        || (inner.type === "TSQualifiedName" && inner.left?.type === "Identifier" && ((checkSpaces.has(inner.left.name) && CHECKED_TYPE.test(inner.right?.name ?? "")) || (spaces.has(inner.left.name) && inner.right?.name === "Checked"))))
      const checkedTo = (type: any) => checkType(type) || Boolean(checkedIn && typed(type) && checkedIn(checker.getTypeFromTypeNode(services.esTreeNodeToTSNodeMap.get(type)), 3))
      const brandMessage = `A proof, a receipt or a sender is never asserted with \`as\`: each comes from the one function that makes it (${MACHINE_REF}).`
      const checkMessage = `A checked value is never asserted with \`as\` or a type guard of the program's own: the spec's \`valid…\` predicate, which narrows to it, or its Schema gives it (${CHECKS_REF}).`
      const secretMessage = `A secret is never asserted with \`as\`, nor spoken in a log or a string: it comes from a decode or a parse, and goes out only through the spec's declassify functions (${SECRETS_REF}).`
      const refuse = (node: any) => {
        if (brandedTo(node.typeAnnotation)) context.report({ node, message: brandMessage })
        else if (node.typeAnnotation?.type === "TSTypeReference" && node.typeAnnotation.typeName?.name === "const") return
        else if (checkedTo(node.typeAnnotation)) context.report({ node, message: checkMessage })
        else if (secretType(node.typeAnnotation) || holds(node.expression) || holdsType(node.typeAnnotation)) context.report({ node, message: secretMessage })
      }
      const spoken = (node: any) => context.report({ node, message: secretMessage })
      return mergeVisitors(syntax?.visitors ?? {}, {
        ImportDeclaration(node: any) {
          for (const specifier of node.specifiers ?? []) if (specifier.type === "ImportSpecifier" && SECRET_TYPE.test(specifier.imported?.name ?? specifier.imported?.value ?? "")) secretNames.add(specifier.local.name)
          if (isGenerated(node.source?.value)) for (const specifier of node.specifiers ?? []) {
            if (specifier.type === "ImportSpecifier" && CHECKED_TYPE.test(specifier.imported?.name ?? specifier.imported?.value ?? "")) checkNames.add(specifier.local.name)
            if (specifier.type === "ImportNamespaceSpecifier") checkSpaces.add(specifier.local.name)
          }
          if (!isRuntime(node.source?.value)) return
          for (const specifier of node.specifiers ?? []) if (specifier.type === "ImportSpecifier" && (specifier.imported?.name ?? specifier.imported?.value) === "Checked") checkNames.add(specifier.local.name)
          for (const specifier of node.specifiers ?? []) if (specifier.type === "ImportSpecifier" && BRANDS.has(specifier.imported?.name ?? specifier.imported?.value)) brands.add(specifier.local.name)
          for (const name of runtimeImportNamespaces(node)) spaces.add(name)
        },
        TSTypeAliasDeclaration(node: any) {
          if (branded(node.typeAnnotation)) brands.add(node.id.name)
          if (secretType(node.typeAnnotation)) secretNames.add(node.id.name)
          if (checkType(node.typeAnnotation)) checkNames.add(node.id.name)
        },
        TSAsExpression: refuse,
        TSTypeAssertion: refuse,
        TSTypePredicate(node: any) {
          const target = node.typeAnnotation?.typeAnnotation ?? node.typeAnnotation
          if (target && brandedTo(target)) context.report({ node, message: brandMessage })
          else if (secretType(node.typeAnnotation) || (target && holdsType(target))) spoken(node)
          else if (target && checkedTo(target)) context.report({ node, message: checkMessage })
        },
        CallExpression(node: any) {
          if (speaks(context, node.callee)) for (const argument of node.arguments) if (heard(argument)) spoken(argument)
          if (node.callee?.type === "MemberExpression" && TEXT_OF.has(memberPropName(node.callee) ?? "") && holds(node.callee.object)) spoken(node.callee)
          if (secretIn) for (const argument of node.arguments) if (/^(?:Identifier|MemberExpression|ChainExpression)$/.test(argument.type) && typed(argument) && SINKS.test(dottedName(context, argument) ?? "") && sinkTakesSecret(checker, services, secretIn, node, argument, dottedName(context, argument)!)) spoken(argument)
          if (secretIn && dottedName(context, node.callee) === "Effect.orDie" && typed(node.arguments[0]) && secretIn(typeArgumentsOf(checker, checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(node.arguments[0])))[1], 3)) spoken(node.arguments[0])
        },
        NewExpression(node: any) {
          if (speaks(context, node.callee)) for (const argument of node.arguments) if (heard(argument)) spoken(argument)
        },
        TemplateLiteral(node: any) {
          for (const expression of node.expressions) if (heard(expression)) spoken(expression)
        },
        BinaryExpression(node: any) {
          if (node.operator === "+") for (const side of [node.left, node.right]) if (heard(side)) spoken(side)
        },
      })
    },
  }
  const requestsRule = {
    meta: { type: "problem" as const, schema: [] },
    create(context: any) {
      const fromRequest = (node: any, depth: number): boolean => within(node, (inner) => {
        if (inner.type === "CallExpression" && inner.callee?.type === "MemberExpression" && REQUEST_READS.has(memberPropName(inner.callee) ?? "")
          && within(inner.callee.object, (part) => part.type === "Identifier" && REQUEST_NAMES.test(part.name))) return true
        if (inner.type !== "Identifier") return false
        const parent = inner.parent
        if (parent?.type === "MemberExpression" && parent.property === inner && !parent.computed) return false
        if (parent?.type === "Property" && parent.key === inner && !parent.computed && !parent.shorthand) return false
        if (REQUEST_NAMES.test(inner.name)) return true
        if (depth === 0) return false
        let scope = context.sourceCode.getScope(inner)
        while (scope && !scope.set.has(inner.name)) scope = scope.upper
        const definition = scope?.set.get(inner.name)?.defs[0]?.node
        return definition?.type === "VariableDeclarator" && Boolean(definition.init) && fromRequest(definition.init, depth - 1)
      })
      return {
        CallExpression(node: any) {
          const callee = node.callee?.type === "Identifier" ? node.callee.name : node.callee?.type === "MemberExpression" ? memberPropName(node.callee) : undefined
          if (!callee || !SENDER_PARSERS.has(callee) || !node.arguments.some((argument: any) => fromRequest(argument, 2))) return
          context.report({ node, message: `${callee} reads the sender a stored log recorded, never one a request carried: who sent an event comes from the host's sign-in (${MACHINE_REF}).` })
        },
      }
    },
  }
  const egressRule = {
    meta: { type: "problem" as const, schema: [] },
    create(context: any) {
      const base = canonicalRoot ?? canonicalPath(context.cwd)
      if (isPackageGenFile(base, context.cwd, context.filename)) return {}
      const file = relativePosixPath(base, context.cwd, context.filename) ?? toPosix(context.filename).split("/").pop()!
      const reported = new Set<number>()
      const report = (node: any, message: string) => {
        if (!reported.has(node.range[0])) context.report({ node, message })
        reported.add(node.range[0])
      }
      const outside = (node: any, name: string) => report(node, `${name} hands what a secret holds to its sink: only a module named *.egress.ts or *.egress.vibe, which review reads, calls it (${SECRETS_REF}).`)
      const refuse = (node: any, name: string) => report(node, `What ${name} releases goes straight into the call that sends it to its sink: never kept, returned or exported, nor given to a log, String, JSON.stringify or an error (${SECRETS_REF}).`)
      const definition = (name: any) => {
        let scope = context.sourceCode.getScope(name)
        while (scope && !scope.set.has(name.name)) scope = scope.upper
        const def = scope?.set.get(name.name).defs[0]
        return def?.type === "FunctionName" ? def.node : def?.node.parent?.kind === "const" && def.node.id.type === "Identifier" ? def.node.init : undefined
      }
      const dotted = (node: any) => dottedName(context, node)
      const says = (node: any): boolean => UNSAID.test(dotted(node) ?? "") || (node?.type === "CallExpression" && unsaid(node))
      const unsaid = (call: any) => (call.type === "CallExpression" || call.type === "NewExpression") && (says(call.callee) || call.arguments.some((argument: any) => says(argument) && !/Error$/.test(dotted(argument) ?? "")))
      const helper = (call: any, at: any) => {
        const fn = call.type === "CallExpression" && call.callee.type === "Identifier" ? definition(call.callee) : undefined
        if (!/Function/.test(fn?.type)) return undefined
        const param = fn.params[call.arguments.indexOf(at)]
        const own = param?.type === "AssignmentPattern" ? param.left : param
        return { fn, variable: context.sourceCode.getDeclaredVariables(fn).find((variable: any) => variable.identifiers.includes(own)) }
      }
      const inside = (call: any, at: any, name: string, seen: Set<unknown>, back: any, each: (reference: any, seen: Set<unknown>, back: any) => void) => {
        const local = helper(call, at)
        if (!local || seen.has(call)) return local
        if (!local.variable) {
          refuse(at, name)
          return local
        }
        const within = new Set(seen).add(call)
        for (const reference of local.variable.references) if (reference.isRead()) each(reference.identifier, within, { fn: local.fn, call, back })
        return local
      }
      const follow = (node: any, name: string, seen: Set<unknown>, back?: any) => {
        for (let at = node; at.parent && !/Function/.test(at.type); at = at.parent)
          if (at.parent.type === "ThrowStatement" || (at.parent.type === "YieldExpression" && at.parent.delegate && at.type === "NewExpression") || (unsaid(at.parent) && at.parent.arguments.includes(at))) return refuse(node, name)
        let at = node
        while (CARRIES.has(at.parent?.type) || (["CallExpression", "NewExpression"].includes(at.parent?.type) && at.parent.callee === at)) at = at.parent
        const into = at.parent
        if ((into?.type === "CallExpression" || into?.type === "NewExpression") && into.arguments.includes(at) && !/^Effect\.succeed\w*$/.test(dotted(into.callee) ?? "")) return void inside(into, at, name, seen, back, (reference, within, next) => follow(reference, name, within, next))
        const fn = into?.type === "ReturnStatement" ? context.sourceCode.getAncestors(into).findLast((node: any) => /Function/.test(node.type)) : into?.body === at && into
        if (back && fn === back.fn) return follow(back.call, name, seen, back.back)
        if (into?.type !== "VariableDeclarator" || into.init !== at || into.id.type !== "Identifier" || into.parent?.parent?.type === "ExportNamedDeclaration") return refuse(node, name)
        for (const variable of context.sourceCode.getDeclaredVariables(into)) {
          if (seen.has(variable)) continue
          seen.add(variable)
          for (const reference of variable.references) if (reference.isRead()) follow(reference.identifier, name, seen, back)
        }
      }
      const released = (node: any, name: string, seen = new Set<unknown>(), back?: any): unknown => {
        if (node.parent?.type === "ImportSpecifier") return node.parent.local.name === name || refuse(node.parent, name)
        const named = node.parent?.type === "MemberExpression" && node.parent.property === node ? node.parent : node
        const call = named.parent
        if (call?.type === "CallExpression" && call.callee === named) return follow(call, name, seen, back)
        if (!["CallExpression", "NewExpression"].includes(call?.type) || !call.arguments.includes(named) || unsaid(call)) return refuse(named, name)
        if (!inside(call, named, name, seen, back, (reference, within, next) => released(reference, name, within, next))) follow(call, name, seen, back)
      }
      const visit = (node: any, name: unknown) => {
        if (typeof name === "string" && RELEASE.test(name)) (EGRESS.test(file) ? released : outside)(node, name)
      }
      return {
        Identifier: (node: any) => visit(node, node.name),
        Literal(node: any) {
          if ([node.parent?.key, node.parent?.property, node.parent?.imported, node.parent?.local].includes(node)) visit(node, node.value)
        },
        TemplateLiteral(node: any) {
          if ([node.parent?.key, node.parent?.property].includes(node)) visit(node, extractStaticString(node))
        },
      }
    },
  }
  const ownRule = {
    meta: { type: "problem" as const, schema: [] },
    create(context: any) {
      const refuse = (node: any) => {
        const source = node.type === "ImportExpression"
          ? extractStaticString(node.source)
          : node.type === "CallExpression"
            ? (isRequireRuntime(node) ? extractStaticString(node.arguments?.[0]) : undefined)
            : node.source?.value
        if (!isRuntime(source) || (source.startsWith(".") && resolve(dirname(context.filename), source) === join(packageOf(context.filename), "gen", "_machine.ts"))) return
        context.report({ node: node.type === "CallExpression" ? node.arguments[0] : node.source, message: `Import the machine runtime from this package's own gen/_machine.ts: a proof or a sender belongs to the package whose copy made it, and another's does not fit (${MACHINE_REF}).` })
      }
      return { ImportDeclaration: refuse, ExportNamedDeclaration: refuse, ExportAllDeclaration: refuse, ImportExpression: refuse, CallExpression: refuse }
    },
  }
  return { rules: { proofs: proofsRule, senders: sendersRule, casts: castsRule, requests: requestsRule, egress: egressRule, own: ownRule } }
}

/** The machine rules on `files`: what `vibestackConfig` applies to every script, for a project that writes its own config. */
export function machineRules(files: string[], root?: string): FlatConfig {
  return {
    files,
    plugins: { machine: createMachinePlugin(root) },
    rules: { "machine/proofs": "error", "machine/senders": "error", "machine/casts": "error", "machine/requests": "error", "machine/egress": "error", "machine/own": "error" },
  }
}

function asConfigArray(value: unknown): FlatConfig[] {
  if (!value) return []
  return Array.isArray(value) ? value as FlatConfig[] : [value as FlatConfig]
}

function mergeSettings(
  base: Record<string, unknown> | undefined,
  extra: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!extra) return base
  if (!base) return extra
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(extra)) {
    const existing = merged[key]
    if (existing && typeof existing === "object" && !Array.isArray(existing) && value && typeof value === "object" && !Array.isArray(value)) {
      merged[key] = { ...(existing as Record<string, unknown>), ...(value as Record<string, unknown>) }
    } else {
      merged[key] = value
    }
  }
  return merged
}

function scopeEntries(entries: readonly FlatConfig[], files: string[], extra: Partial<FlatConfig> = {}): FlatConfig[] {
  return entries.map((entry) => {
    const mergedSettings = mergeSettings(
      entry.settings as Record<string, unknown> | undefined,
      extra.settings as Record<string, unknown> | undefined,
    )
    return {
      ...entry,
      ...extra,
      files,
      rules: { ...((entry.rules as Record<string, unknown> | undefined) ?? {}), ...((extra.rules as Record<string, unknown> | undefined) ?? {}) },
      ...(mergedSettings ? { settings: mergedSettings } : {}),
    }
  })
}

const CLASSIC_HOOK_RULES = {
  "react-hooks/rules-of-hooks": "error",
  "react-hooks/exhaustive-deps": "warn",
} as const

function createReactEntries(react: any, reactHooks: any, ignores: string[] = []): FlatConfig[] {
  const reactConfigs = asConfigArray(react?.configs?.["recommended-type-checked"])
  const hooksConfigs: FlatConfig[] = reactHooks
    ? [{ plugins: { "react-hooks": reactHooks }, rules: CLASSIC_HOOK_RULES }]
    : []
  const combined = [...reactConfigs, ...hooksConfigs]
  const reactRulesObj = reactConfigs.reduce<Record<string, unknown>>((acc, c) => ({ ...acc, ...(c.rules ?? {}) }), {})
  const deduped = reactHooks
    ? Object.fromEntries(
        (["rules-of-hooks", "exhaustive-deps"] as const)
          .filter((rule) => `@eslint-react/${rule}` in reactRulesObj)
          .map((rule) => [`@eslint-react/${rule}`, "off"]),
      )
    : {}
  return scopeEntries(combined, ["**/*.tsx"], { ...(ignores.length ? { ignores } : {}), rules: deduped })
}

const ESLINT_CONFIG_FILES = ["eslint.config.{js,mjs,cjs,ts,mts,cts}"]
const emittedMajorNotices = new Set<string>()

const VERSION_RULE_SCHEMA = [{
  type: "object",
  properties: {
    current: { type: "string" },
    latest: { type: "string" },
    mode: { type: "string" },
    movingLatestUrl: { type: "boolean" },
    zeroVerMajor: { type: "boolean" },
    allowMajor: { type: "integer", minimum: 0 },
    major: { type: "string", enum: ["notice", "warn", "off"] },
  },
  additionalProperties: false,
}]

function createVibestackVersionPlugin() {
  const evaluate = (context: any) => {
    const raw = (context.options?.[0] ?? {}) as {
      current?: string
      latest?: string
      mode?: ProjectVibestackInfo["mode"]
      movingLatestUrl?: boolean
      zeroVerMajor?: boolean
      allowMajor?: number
      major?: "notice" | "warn" | "off"
    }
    if (!raw.current || !raw.latest) return undefined
    const info: ProjectVibestackInfo = {
      mode: raw.mode ?? "installed",
      version: raw.current,
      isLocalLink: false,
      movingLatestUrl: Boolean(raw.movingLatestUrl),
    }
    const drift = classifyVersionDrift(raw.current, raw.latest, {
      movingLatestUrl: raw.movingLatestUrl,
      zeroVerMajor: raw.zeroVerMajor,
      allowMajor: raw.allowMajor,
    })
    return { raw, info, drift, latest: raw.latest }
  }
  const reportAtTop = (context: any, node: AstNode, message: string) => {
    context.report({ node, loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } }, message })
  }
  const versionRule = {
    meta: { type: "problem" as const, schema: VERSION_RULE_SCHEMA },
    create(context: any) {
      return {
        Program(node: AstNode) {
          const checked = evaluate(context)
          if (!checked) return
          if (checked.drift === "minor-or-patch" || checked.drift === "moving-latest-url") {
            reportAtTop(context, node, formatVersionDiagnostic(checked.drift, checked.info, checked.latest))
            return
          }
          if (checked.drift === "major" && (checked.raw.major ?? "notice") === "notice") {
            const key = `${checked.raw.current}->${checked.latest}`
            if (!emittedMajorNotices.has(key)) {
              emittedMajorNotices.add(key)
              process.stderr.write(`warning [vibestack/version]: ${formatVersionDiagnostic("major", checked.info, checked.latest)}\n`)
            }
          }
        },
      }
    },
  }
  const majorVersionRule = {
    meta: { type: "suggestion" as const, schema: VERSION_RULE_SCHEMA },
    create(context: any) {
      return {
        Program(node: AstNode) {
          const checked = evaluate(context)
          if (checked?.drift === "major") {
            reportAtTop(context, node, formatVersionDiagnostic("major", checked.info, checked.latest))
          }
        },
      }
    },
  }
  return { rules: { version: versionRule, "major-version": majorVersionRule } }
}

function createVersionEntries(
  root: string,
  versionCheck: boolean | VibestackVersionCheckOptions | undefined,
  tsPlugin: any,
): FlatConfig[] {
  if (versionCheck === false) return []
  const info = detectProjectVibestack(root)
  if (info.mode === "authoring" || info.mode === "none" || !info.version) return []
  const opts: VibestackVersionCheckOptions = typeof versionCheck === "object" ? versionCheck : {}
  const env = opts.env ?? process.env
  if (info.isLocalLink && env.VIBESTACK_CHECK_VERSION !== "1" && !env.VIBESTACK_LATEST_VERSION) {
    return []
  }
  const majorMode = opts.major ?? "notice"
  const latest = resolveLatestVersionSync({ ...(opts.cacheFile ? { cacheFile: opts.cacheFile } : {}), env })
  const ruleOptions: Record<string, unknown> = {
    current: info.version,
    latest: latest ?? "",
    mode: info.mode,
    movingLatestUrl: info.movingLatestUrl,
    zeroVerMajor: Boolean(opts.zeroVerMajor),
    major: majorMode,
    ...(opts.allowMajor !== undefined ? { allowMajor: opts.allowMajor } : {}),
  }
  const rules: Record<string, unknown> = {
    "vibestack/version": ["error", ruleOptions],
    ...(majorMode === "warn" ? { "vibestack/major-version": ["warn", ruleOptions] } : {}),
  }
  const entry: FlatConfig = {
    name: "vibestack/version",
    files: ESLINT_CONFIG_FILES,
    plugins: { vibestack: createVibestackVersionPlugin() },
    rules,
  }
  if (tsPlugin?.parser && isEslintParser(tsPlugin.parser)) {
    entry.languageOptions = {
      parser: createGuardedParser(tsPlugin.parser),
      parserOptions: { projectService: false, project: false, program: null, tsconfigRootDir: root },
    }
  }
  return [entry]
}

const CODE_FILES = ["**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx,vibe,vibex}"]
const TS_FILES = ["**/*.{ts,tsx,mts,cts}"]
const TAILWIND_IGNORES = ["**/test/**", "**/deploy/**", "**/*.config.ts", "**/alchemy.run.ts"]
const REFRESH_IGNORES = ["**/test/**", "**/*.meta.tsx", "**/*.stories.tsx"]

function scopeToTsx(patterns: readonly string[]): string[] {
  const out: string[] = []
  for (const pattern of patterns) {
    if (pattern.endsWith("/**")) out.push(`${pattern}/*.tsx`)
    else if (pattern.endsWith("/**/*")) out.push(`${pattern}.tsx`)
    else if (/\.\{[^}]*\}$/.test(pattern)) out.push(pattern.replace(/\.\{[^}]*\}$/, ".tsx"))
    else if (/\.[a-z]+$/i.test(pattern)) { if (pattern.endsWith(".tsx")) out.push(pattern) }
    else out.push(`${pattern.replace(/\/+$/, "")}/**/*.tsx`)
  }
  return [...new Set(out)]
}

/** An image with no alt or aria-hidden. */
const IMAGE_ALT = {
  selector: "JSXOpeningElement[name.name='img']:not(:has(JSXAttribute[name.name=/^(alt|aria-hidden)$/])):not(:has(JSXSpreadAttribute))",
  message: "Give an img alt text that says what it shows, or alt=\"\" when it only decorates.",
}

/** Modules whose components draw only an icon, hidden from screen readers, so that it names no button or link. */
const ICON_MODULES = /^(?:lucide-react|@radix-ui\/react-icons|react-icons|@heroicons\/react|@tabler\/icons-react|@phosphor-icons\/react|react-feather|@mui\/icons-material)(?:\/|$)/
/** Attributes that give an element a name, or may: a label, a title, children passed as a prop, raw HTML. */
const NAMING_ATTRIBUTES = new Set(["aria-label", "aria-labelledby", "title", "children", "dangerouslySetInnerHTML"])

/** The name of a JSX element or attribute as written: `a`, `Popover.Trigger`, `aria-label`. */
function jsxName(name: any): string {
  if (name?.type === "JSXMemberExpression") return `${jsxName(name.object)}.${name.property.name}`
  if (name?.type === "JSXNamespacedName") return `${name.namespace.name}:${name.name.name}`
  return name?.type === "JSXIdentifier" ? name.name : ""
}

/** The attribute of a JSX element with this name. */
function jsxAttribute(element: any, name: string): any {
  return element.openingElement.attributes.find((attribute: any) => attribute.type === "JSXAttribute" && jsxName(attribute.name) === name)
}

/** Whether JSX children give a screen reader something to say: text, an expression, an image with alt text, a labelled element, or a component that may render text and is no icon. Nothing under aria-hidden counts. */
function namesControl(children: readonly any[], icons: ReadonlySet<string>): boolean {
  return children.some((child) => {
    if (child.type === "JSXText") return /\S/.test(child.value)
    if (child.type === "JSXExpressionContainer") return child.expression.type !== "JSXEmptyExpression"
    if (child.type === "JSXFragment") return namesControl(child.children, icons)
    if (child.type !== "JSXElement") return true
    if (jsxAttribute(child, "aria-hidden")) return false
    if (child.openingElement.attributes.some((attribute: any) => attribute.type === "JSXSpreadAttribute" || NAMING_ATTRIBUTES.has(jsxName(attribute.name)))) return true
    const name = jsxName(child.openingElement.name)
    const alt = name === "img" ? jsxAttribute(child, "alt")?.value : undefined
    if (name === "img") return alt?.type === "JSXExpressionContainer" || /\S/.test(alt?.value ?? "")
    if (/^[a-z]/.test(name) || name.endsWith("Icon") || icons.has(name.split(".")[0]!)) return namesControl(child.children, icons)
    return true
  })
}

/** Whether a button or link takes its name from elsewhere: as the slot child of asChild, as children passed as a prop, or as an element passed in a prop, which the component fills with its own children or a translation. */
function namedElsewhere(element: any): boolean {
  const parent = element.parent
  if (parent?.type === "JSXElement" && jsxAttribute(parent, "asChild")) return true
  if (parent?.type === "Property" && parent.value === element && !parent.computed && (parent.key.name ?? parent.key.value) === "children") return true
  for (let up = parent; up; up = up.parent) {
    if (up.type === "JSXAttribute") return true
    if (!["JSXExpressionContainer", "ObjectExpression", "ArrayExpression", "Property"].includes(up.type)) return false
  }
  return false
}

/** Refuses a button, Button or link with nothing a screen reader can say: no text, expression, image with alt text, label, or component other than an icon, counting a component imported from an icon library as an icon. */
const namesRule = {
  meta: { type: "problem" as const, schema: [] },
  create(context: any) {
    const icons = new Set<string>()
    const controls: any[] = []
    return {
      ImportDeclaration(node: any) {
        if (ICON_MODULES.test(String(node.source.value))) for (const specifier of node.specifiers) icons.add(specifier.local.name)
      },
      JSXElement(node: any) {
        const name = jsxName(node.openingElement.name)
        if ((name === "a" && jsxAttribute(node, "href")) || name === "button" || name === "Button") controls.push(node)
      },
      "Program:exit"() {
        for (const control of controls) {
          const attributes = control.openingElement.attributes as any[]
          if (attributes.some((attribute) => attribute.type === "JSXSpreadAttribute" || NAMING_ATTRIBUTES.has(jsxName(attribute.name)) || jsxName(attribute.name) === "aria-hidden")) continue
          if (namedElsewhere(control) || namesControl(control.children, icons)) continue
          context.report({ node: control.openingElement, message: "A button or link with no text has no name a screen reader can say: give it an aria-label, or text in a visually hidden span." })
        }
      },
    }
  },
}

function scopeToCn(patterns: readonly string[]): string[] {
  const out: string[] = []
  for (const pattern of patterns) {
    if (pattern.endsWith("/**")) out.push(`${pattern}/cn.ts`)
    else if (pattern.endsWith("/**/*")) out.push(`${pattern.slice(0, -1)}cn.ts`)
    else if (/\/\*\*\/\*\.\{[^}]*\}$/.test(pattern)) out.push(pattern.replace(/\/\*\*\/\*\.\{[^}]*\}$/, "/**/cn.ts"))
    else if (!/\.[a-z]+$/i.test(pattern)) out.push(`${pattern.replace(/\/+$/, "")}/**/cn.ts`)
  }
  return [...new Set(out)]
}

/** The `.vibe` and `.vibex` files beside what an `own` pattern names. */
const vibePattern = (pattern: string): string => pattern.endsWith("/**") ? `${pattern}/*.{vibe,vibex}`
  : pattern.endsWith("/**/*") ? `${pattern}.{vibe,vibex}`
  : /\.\{[^}]*\}$/.test(pattern) ? pattern.replace(/\.\{[^}]*\}$/, ".{vibe,vibex}")
  : /\.[a-z]+$/i.test(pattern) ? pattern.replace(/\.[a-z]+$/i, ".{vibe,vibex}")
  : `${pattern.replace(/\/+$/, "")}/**/*.{vibe,vibex}`
/** The rules an entry of `extra` may not turn down: vibestackConfig applies them after it, so it can neither turn them off nor change their options. */
const UNWEAKENED = /^(?:code|machine|barrel)\/|^no-console$/
/** Refuses an `extra` entry that sets one of those rules to anything but an error. */
const refuseWeakened = (extra: readonly FlatConfig[]) => {
  for (const entry of extra) for (const [rule, setting] of Object.entries((entry?.rules ?? {}) as Record<string, unknown>)) {
    const severity = Array.isArray(setting) ? setting[0] : setting
    if (UNWEAKENED.test(rule) && severity !== "error" && severity !== 2) {
      throw new Error(`vibestackConfig: extra sets ${rule} to ${JSON.stringify(severity)}. code/*, machine/*, barrel/* and no-console stay errors (${WRITING_REF}): fix what they report, or change the commented or scheduled ratchet only when the user asks.`)
    }
  }
}

/**
 * Reusable ESLint flat-config preset for Vibestack repositories. Consumers pass the ESLint plugins
 * installed in their own project, keeping `eslint.config.js` concise while enforcing stack rules,
 * workspace boundaries, design-system tokens, code discipline, and barrel-only exports.
 */
export function vibestackConfig(options: VibestackConfigOptions): FlatConfig[] {
  const { root, plugins, design, extra = [] } = options
  refuseWeakened(extra)
  const tsx = options.tsx ?? ["packages/ui/**/*.{ts,tsx}", "apps/**/*.{ts,tsx}"]
  const own = options.own ?? ["apps/**", "packages/**"]
  const uiPackage = options.uiPackage ?? "packages/ui"
  const untyped = options.untyped ?? ["*.{js,ts}", "**/alchemy.run.ts", "**/deploy/**", "**/.storybook/**", ...(design ? [`${design}/**`] : [])]
  const commented = options.commented ?? {}
  const scheduled = options.scheduled ?? {}
  const jsPlugin = plugins.js as any
  const tsPlugin = plugins.tseslint as any
  const vibeParser = plugins.vibelang as EslintParser | undefined
  const genIgnores = [...new Set(["gen/", "apps/*/gen/", "packages/*/gen/", ...workspaceMemberDirs(root).map((d) => `${d}/gen/`)])]
  const entries: FlatConfig[] = [
    { ignores: [...DEFAULT_IGNORES, ...genIgnores, ...(options.ignores ?? [])] },
    { linterOptions: { reportUnusedDisableDirectives: "error", reportUnusedInlineConfigs: "error" } },
    ...asConfigArray(jsPlugin?.configs?.recommended),
    ...(tsPlugin?.plugin ? [{ plugins: { "@typescript-eslint": tsPlugin.plugin } }] : []),
    ...scopeEntries(asConfigArray(tsPlugin?.configs?.recommendedTypeChecked), TS_FILES),
  ]

  const generalRules: Record<string, unknown> = {
    "no-restricted-imports": ["error", { patterns: STACK_IMPORT_PATTERNS }],
    "no-regex-spaces": "off",
    "no-warning-comments": ["error", { terms: ["todo", "fixme", "legacy", "deprecated"], location: "anywhere" }],
    "no-eval": "error",
    "no-new-func": "error",
  }
  const generalEntry: FlatConfig = { files: CODE_FILES, rules: generalRules }
  if (plugins.boundaries) {
    generalEntry.plugins = { boundaries: plugins.boundaries }
    generalEntry.settings = { "boundaries/elements": [{ type: "package", pattern: ["packages/*", "apps/*"], capture: ["name"] }] }
    generalRules["boundaries/dependencies"] = ["error", {
      default: "disallow",
      policies: [{ from: { element: { type: "package" } }, allow: { to: { element: { type: "package", captured: { name: "{{ from.element.captured.name }}" } } } } }],
    }]
    generalRules["boundaries/no-unknown-dependencies"] = "error"
  }
  entries.push(generalEntry)

  entries.push({
    files: TS_FILES,
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: root } },
    rules: {
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
      "@typescript-eslint/no-unused-expressions": ["error", { allowShortCircuit: true, allowTernary: true }],
      "@typescript-eslint/no-floating-promises": ["error", { allowForKnownSafeCalls: [{ from: "package", package: "node:test", name: ["test", "describe", "it"] }] }],
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { arguments: false } }],
      ...(tsPlugin?.configs?.recommendedTypeChecked ? { "@typescript-eslint/switch-exhaustiveness-check": "error" } : {}),
    },
  })

  entries.push({ ignores: ["**/test/**"], rules: { "max-lines-per-function": ["error", { max: 250, skipBlankLines: true, skipComments: true }] } })

  if (vibeParser) {
    const disableTyped = asConfigArray(tsPlugin?.configs?.disableTypeChecked)
    entries.push(...scopeEntries(disableTyped.length ? disableTyped : [{}], ["**/*.{vibe,vibex}"], {
      languageOptions: { parser: vibeParser, parserOptions: { projectService: false } },
      rules: {
        "no-undef": "off",
        "no-unused-vars": "off",
        "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
        "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
        "@typescript-eslint/no-unused-expressions": ["error", { allowShortCircuit: true, allowTernary: true }],
      },
    }))
  }

  const noReact = { regex: "^react(?:-dom)?(?:/|$)", message: "Domain, contract, driver and shell code does not import React." }
  const noEmulator = { regex: "^vibestack/emulate(?:/|$)", message: `An emulator stands in for a service in tests and the project CLI; an application's src/ talks to the real service (${TESTS_REF}).` }
  const shellFiles = ["**/*.{schema,contract}.ts", "**/test/drivers/**", "**/*.vibe"]
  const appSource = ["apps/*/src/**", "**/apps/*/src/**"]
  entries.push(
    { files: shellFiles, rules: { "no-restricted-imports": ["error", { patterns: [...STACK_IMPORT_PATTERNS, noReact] }] } },
    { files: appSource, ignores: shellFiles, rules: { "no-restricted-imports": ["error", { patterns: [...STACK_IMPORT_PATTERNS, noEmulator] }] } },
    { files: appSource.flatMap((dir) => shellFiles.filter((glob) => !glob.includes("test/")).map((glob) => `${dir.slice(0, -2)}${glob}`)), rules: { "no-restricted-imports": ["error", { patterns: [...STACK_IMPORT_PATTERNS, noReact, noEmulator] }] } },
  )

  if (plugins.react || plugins.reactHooks) {
    entries.push(...createReactEntries(plugins.react, plugins.reactHooks, untyped))
  }

  if (tsPlugin?.configs?.disableTypeChecked && untyped.length) {
    entries.push(...scopeEntries(asConfigArray(tsPlugin.configs.disableTypeChecked), untyped))
  }

  if (plugins.refresh && own.length) {
    const refreshFiles = scopeToTsx(own)
    if (refreshFiles.length) {
      entries.push(...scopeEntries(asConfigArray((plugins.refresh as any)?.configs?.vite), refreshFiles, { ignores: REFRESH_IGNORES }))
    }
  }

  if (design && plugins.tailwind) {
    const tokensFile = join(root, design, "tokens.json")
    if (existsSync(tokensFile)) {
      const tokens = parseTokens(JSON.parse(readFileSync(tokensFile, "utf8")))
      const dsConfigs = designSystem({ tailwind: plugins.tailwind, tokens, entryPoint: join(root, design, "generated/theme.css") })
      const tsxOnly = scopeToTsx(tsx)
      const tailwindFiles = [...new Set([...tsxOnly, ...scopeToCn(tsx)])]
      for (const entry of dsConfigs as unknown as FlatConfig[]) {
        const onlyTsx = Array.isArray(entry.files) && entry.files.length > 0
          && entry.files.every((pattern) => typeof pattern === "string" && pattern.endsWith(".tsx"))
        const scopedFiles = onlyTsx ? tsxOnly : tailwindFiles
        if (scopedFiles.length === 0) continue
        entries.push(...scopeEntries([entry], scopedFiles, onlyTsx ? {} : { ignores: TAILWIND_IGNORES, settings: { "better-tailwindcss": { cwd: join(root, design) } } }))
      }
    }
  }

  if (uiPackage && tsx.length) {
    entries.push({
      files: tsx,
      ignores: [`${uiPackage}/**`],
      plugins: { a11y: { rules: { names: namesRule } } },
      rules: {
        "no-restricted-globals": ["error", ...["alert", "confirm", "prompt"].map((name) => ({ name, message: "Use Dialog or Alert from the workspace UI package." }))],
        "no-restricted-syntax": ["error", { selector: "JSXOpeningElement[name.name=/^(input|textarea)$/]", message: "Use Input, Textarea or Checkbox from the workspace UI package." }, IMAGE_ALT],
        "a11y/names": "error",
      },
    })
  }

  entries.push(...extra)
  entries.push(machineRules([...TS_FILES, ...(vibeParser ? ["**/*.{vibe,vibex}"] : [])], root))

  if (own.length) {
    const codePlugin = createCodePlugin(root, { commented, scheduled, uiPackage })
    const ownVibe = vibeParser ? own.map(vibePattern) : []
    if (tsPlugin?.parser && isEslintParser(tsPlugin.parser)) {
      entries.push({ files: own, ignores: ["**/*.{vibe,vibex}"], languageOptions: { parser: createGuardedParser(tsPlugin.parser) } })
    }
    if (vibeParser) entries.push({ files: ownVibe, languageOptions: { parser: createGuardedParser(vibeParser) } })
    entries.push({ files: [...new Set([...own, ...ownVibe])], plugins: { code: codePlugin }, rules: { "no-console": "error", "code/comments": ["error", { left: commented }], "code/effects": ["error", { left: scheduled }], "code/tests": "error", "code/secrets": "error", "code/hazards": "error", "code/console": "error" } })
    if (uiPackage) {
      entries.push({ files: [`${uiPackage}/src/components/**`], ignores: ["**/*.meta.tsx"], rules: { "code/comments": ["error", { jsdoc: true, left: commented }] } })
    }
  }

  entries.push(...createVersionEntries(root, options.versionCheck, tsPlugin))
  return withWorkspaceBarrels(entries, { root, allowExports: options.allowExports, allowImports: options.allowImports })
}
