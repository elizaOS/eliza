import { existsSync, globSync, readFileSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { basename, dirname, join, matchesGlob, posix, relative, resolve, sep } from "node:path"
import { loadConfig, workspaceGlobs, workspaceMemberDirs } from "./config.ts"
import { designSystem } from "./design/eslint.ts"
import { parseTokens } from "./design/tokens.ts"
import { IN_REPO_WORKTREES, TOOL_IGNORE_DIRS } from "./skill-links.ts"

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

function parseOptions(options: WorkspaceBarrelsOptions): { readonly root: string; readonly ratchet: NormalizedRatchet } {
  if (!options || typeof options.root !== "string" || !options.root.trim()) {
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
  const citation = `${escapeRegex(specDir)}\\/\\S+\\.md, "(?:[^"]|"(?=[^\\s"';),\`])[^"]*")+"`
  return new RegExp(String.raw`^\s*${citation}(?:; ${citation})*\s*$`)
}
const SUPPRESSIBLE_RE = String.raw`(?!code\/|barrel\/|machine\/|no-console\b)[\w@/-]+`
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
          new SyntaxError(`Inline config here is only "eslint-disable[-next-line|-line] <rule>, … -- <reason>", never for code/*, barrel/*, machine/* or no-console, and "eslint-enable" (${WRITING_REF}).`),
          { lineNumber: loose.loc.start.line, column: loose.loc.start.column + 1 },
        )
      }
      return parsed
    },
  }
  protectedParsers.add(wrapped)
  return wrapped
}

function createCodePlugin(root: string) {
  const canonicalRoot = canonicalPath(root)
  const specDir = (() => { try { return loadConfig(canonicalRoot).spec.dir } catch { return "spec" } })()
  const codeDirectives = directivesFor(specDir)
  const withinFunction = (node: AstNode | undefined): boolean =>
    Boolean(node) && (/Function/.test(String(node?.type ?? "")) || withinFunction(node?.parent as AstNode | undefined))
  const isDocComment = (context: any, comment: any) =>
    Boolean(context.options[0]?.jsdoc) && comment.type === "Block" && String(comment.value).startsWith("*")
    && !withinFunction(context.sourceCode.getNodeByRangeIndex(comment.range[0]))
  const leftSchema = { type: "object", additionalProperties: { type: "integer", minimum: 1 } }
  const reportIfExcess = (context: any, node: AstNode, found: any[], kind: "commented" | "scheduled") => {
    const limits = context.options[0]?.left as Record<string, number> | undefined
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
  const effectHookMsg = `No effect hooks: shared state lives in the spec-backed Machine (${WRITING_REF}).`
  const timerMsg = `No timers: wait with Effect in VibeLang, or let the Machine say when (${WRITING_REF}).`
  const bannedScheduling = new Map<string, string>([
    ["useEffect", effectHookMsg],
    ["useLayoutEffect", effectHookMsg],
    ["useInsertionEffect", effectHookMsg],
    ["setTimeout", timerMsg],
    ["setInterval", timerMsg],
    ["setImmediate", timerMsg],
    ["queueMicrotask", timerMsg],
    ["requestAnimationFrame", timerMsg],
    ["requestIdleCallback", timerMsg],
  ])
  const effectsRule = {
    meta: { type: "problem" as const, schema: [{ type: "object", properties: { left: leftSchema }, additionalProperties: false }] },
    create(context: any) {
      const found: any[] = []
      return {
        Identifier(node: any) {
          const message = bannedScheduling.get(node.name)
          if (!message) return
          const parent = node.parent
          if (parent?.type === "ImportSpecifier" && parent.local === node && parent.imported?.name === node.name) return
          if (parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand && parent.parent?.type === "ObjectExpression") return
          if ((parent?.type === "TSPropertySignature" || parent?.type === "TSMethodSignature") && parent.key === node && !parent.computed) return
          found.push({ node, message })
        },
        MemberExpression(node: any) {
          if (!node.computed || node.property?.type !== "Literal" || typeof node.property.value !== "string") return
          const message = bannedScheduling.get(node.property.value)
          if (message) found.push({ node: node.property, message })
        },
        "Program:exit": (node: AstNode) => reportIfExcess(context, node, found, "scheduled"),
      }
    },
  }
  const snapshotMatchers = new Set(["toMatchSnapshot", "toMatchInlineSnapshot", "toMatchFileSnapshot", "toHaveScreenshot", "toMatchScreenshot"])
  const testsRule = {
    meta: { type: "problem" as const, schema: [] },
    create(context: any) {
      if (!/(^|[\\/])test[\\/]/.test(relative(root, context.filename))) return {}
      return {
        CallExpression(node: any) {
          const callee = node.callee
          if (callee?.type !== "MemberExpression" || callee.computed || callee.property?.type !== "Identifier") return
          if (snapshotMatchers.has(callee.property.name)) {
            context.report({ node: callee.property, message: `No snapshots or screenshots: assert what a user can observe (${TESTS_REF}).` })
          }
          const argument = node.arguments?.[0]
          const specifier = argument?.type === "ImportExpression" ? argument.source : argument
          if (callee.object?.type === "Identifier" && callee.object.name === "vi" && /^(?:mock|doMock)$/.test(callee.property.name)
            && specifier?.type === "Literal" && typeof specifier.value === "string" && /^(?:\.\.?)?\//.test(specifier.value)) {
            context.report({ node: specifier, message: `No mocks of your own code: run it, and fake only a service at its network boundary (${TESTS_REF}).` })
          }
        },
        ImportDeclaration(node: any) {
          if (node.source?.value === "node:test") context.report({ node: node.source, message: `Tests run on Vitest, not node:test (${STACK_REF}).` })
        },
      }
    },
  }
  const isEnv = (node: any): boolean => node?.type === "MemberExpression" && !node.computed && node.property?.name === "env"
  const envObject = (node: any): boolean => node?.type === "Identifier" ? node.name === "env" : isEnv(node)
  const secretsRule = {
    meta: { type: "problem" as const, schema: [] },
    create(context: any) {
      const noDefault = (name: string, fallback: any) => {
        if ((fallback?.type === "Literal" && typeof fallback.value === "string" && fallback.value !== "") || (fallback?.type === "TemplateLiteral" && fallback.quasis.some((q: any) => q.value.cooked))) {
          context.report({ node: fallback, message: `No default for ${name}: a missing secret fails at startup instead of running with a known value.` })
        }
      }
      return {
        MemberExpression(node: any) {
          const name = node.computed ? (node.property?.type === "Literal" ? node.property.value : undefined) : node.property?.name
          if (typeof name === "string" && /^VITE_/.test(name) && SECRET_NAME.test(name) && isEnv(node.object) && node.object.object?.type === "MetaProperty") {
            context.report({ node: node.property, message: "A VITE_ variable is compiled into the page anyone can read: keep the secret in the server's environment." })
          }
        },
        LogicalExpression(node: any) {
          const left = node.left
          const name = left?.type === "MemberExpression" && !left.computed ? left.property?.name : undefined
          if ((node.operator === "??" || node.operator === "||") && typeof name === "string" && SECRET_NAME.test(name) && envObject(left.object)) noDefault(name, node.right)
        },
        VariableDeclarator(node: any) {
          if (node.id?.type !== "ObjectPattern" || !envObject(node.init)) return
          for (const property of node.id.properties) {
            const name = property.key?.type === "Identifier" ? property.key.name : property.key?.value
            if (property.value?.type === "AssignmentPattern" && typeof name === "string" && SECRET_NAME.test(name)) noDefault(name, property.value.right)
          }
        },
      }
    },
  }
  const named = (node: any, names: RegExp): boolean => node?.type === "Identifier" ? names.test(node.name)
    : node?.type === "MemberExpression" && !node.computed && node.object?.type === "Identifier" && /^(?:window|globalThis|self)$/.test(node.object.name) && names.test(node.property?.name)
  const text = (node: any): string | undefined => node?.type === "Literal" && typeof node.value === "string" ? node.value
    : node?.type === "TemplateLiteral" ? node.quasis.map((quasi: any) => quasi.value.cooked ?? "").join("") : undefined
  /** The SQL pieces of a template or a `+` chain: each value, with the SQL text written just before it. */
  const sqlParts = (node: any): { before: string; value: any }[] | undefined => {
    if (node?.type === "TemplateLiteral") return node.expressions.map((value: any, i: number) => ({ before: node.quasis[i]?.value.cooked ?? "", value }))
    if (node?.type !== "BinaryExpression" || node.operator !== "+") return undefined
    const flat: any[] = []
    const walk = (n: any): void => { if (n?.type === "BinaryExpression" && n.operator === "+") { walk(n.left); walk(n.right) } else flat.push(n) }
    walk(node)
    let before = ""
    return flat.flatMap((n) => { const literal = text(n); if (literal !== undefined && n.type === "Literal") { before += literal; return [] } const part = { before, value: n }; before = ""; return [part] })
  }
  /** Where an interpolated value lands as data: in quotes, after a comparison, in IN (…), VALUES (…) or a list. A table or column name lands elsewhere. */
  const VALUE_POSITION = /(?:['"%]|[=<>]|\bLIKE|\bIN\s*\(|\bVALUES\s*\(|,)\s*$/i
  const placeholders = (n: any) => n?.type === "CallExpression" && n.callee?.property?.name === "join"
  const hazardsRule = {
    meta: { type: "problem" as const, schema: [] },
    create(context: any) {
      const inTest = /(^|[\\/])test[\\/]/.test(relative(root, context.filename))
      const appSource = /(^|[\\/])apps[\\/][^\\/]+[\\/]src[\\/]/.test(relative(root, context.filename))
      return {
        ImportExpression(node: any) {
          if (appSource && /^vibestack\/emulate(?:\/|$)/.test(text(node.source) ?? "")) {
            context.report({ node: node.source, message: `An emulator stands in for a service in tests and the project CLI; an application's src/ talks to the real service (${TESTS_REF}).` })
          }
        },
        CallExpression(node: any) {
          const callee = node.callee
          if (callee?.type !== "MemberExpression" || callee.computed) return
          const method = callee.property?.name
          const [first, second, third] = node.arguments ?? []
          if (method === "postMessage" && named(callee.object, /^(?:parent|opener|top)$/) && text(second) === "*") {
            context.report({ node: second, message: "postMessage to \"*\" hands the message to whatever page embeds or opened this one: name its origin." })
          }
          if (method === "open" && named(callee.object, /^window$/) && node.parent?.type === "ExpressionStatement" && !/^_(?:self|parent|top)$/.test(text(second) ?? "") && (third === undefined || (text(third) !== undefined && !/noopener/.test(text(third)!)))) {
            context.report({ node: callee.property, message: "window.open without \"noopener\" lets the opened page navigate this one: pass \"noopener,noreferrer\" as its third argument." })
          }
          const receiver = callee.object?.type === "Identifier" ? callee.object.name : callee.object?.property?.name
          const sql = method === "prepare" || (method === "exec" && /sql|db|database/i.test(receiver ?? ""))
          const injected = sql ? sqlParts(first)?.find(({ before, value }) => VALUE_POSITION.test(before) && !placeholders(value)) : undefined
          if (injected) {
            context.report({ node: injected.value, message: "SQL built by interpolation runs what the value says: write ? placeholders and pass the values as bindings." })
          }
        },
        ThrowStatement(node: any) {
          if (inTest) return
          const made = node.argument
          if ((made?.type === "NewExpression" || made?.type === "CallExpression") && /\bnot (?:yet )?implemented\b/i.test(text(made.arguments?.[0]) ?? "")) {
            context.report({ node, message: "A stub is left: implement it, or remove what calls it." })
          }
        },
      }
    },
  }
  return { rules: { comments: commentsRule, effects: effectsRule, tests: testsRule, secrets: secretsRule, hazards: hazardsRule } }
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
/** Where a value goes out as text: a log, or a string made of it. */
const SPOKEN = /^(?:console|Console)\.\w+$|^Effect\.log\w*$|^String$/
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
      const holds = (node: any) => Boolean(secretIn && typed(node) && secretIn(checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(node)), 3))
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
      return {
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
          if (checker && SPOKEN.test(context.sourceCode.getText(node.callee))) for (const argument of node.arguments) if (holds(argument)) spoken(argument)
          if (node.callee?.type === "MemberExpression" && TEXT_OF.has(memberPropName(node.callee) ?? "") && holds(node.callee.object)) spoken(node.callee)
        },
        TemplateLiteral(node: any) {
          for (const expression of node.expressions) if (holds(expression)) spoken(expression)
        },
        BinaryExpression(node: any) {
          if (node.operator === "+") for (const side of [node.left, node.right]) if (holds(side)) spoken(side)
        },
      }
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
      const dotted = (node: any, seen = new Set<unknown>()): string | undefined => {
        const at = node?.type === "ChainExpression" ? node.expression : node
        const alias = at?.type === "Identifier" ? definition(at) : undefined
        if (at?.type === "Identifier") return /^(?:Identifier|MemberExpression|ChainExpression)$/.test(alias?.type) && !seen.has(alias) ? dotted(alias, seen.add(alias)) : at.name
        const object = at?.type === "MemberExpression" ? dotted(at.object, seen) : undefined
        const property = object && memberPropName(at)
        return property && (/^(?:globalThis|window|self)$/.test(object) ? property : `${object}.${property}`)
      }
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

/**
 * Reusable ESLint flat-config preset for Vibestack repositories. Consumers pass the ESLint plugins
 * installed in their own project, keeping `eslint.config.js` concise while enforcing stack rules,
 * workspace boundaries, design-system tokens, code discipline, and barrel-only exports.
 */
export function vibestackConfig(options: VibestackConfigOptions): FlatConfig[] {
  const { root, plugins, design, extra = [] } = options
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
      rules: {
        "no-restricted-globals": ["error", ...["alert", "confirm", "prompt"].map((name) => ({ name, message: "Use Dialog or Alert from @repo/ui." }))],
        "no-restricted-syntax": ["error", { selector: "JSXOpeningElement[name.name=/^(input|textarea)$/]", message: "Use Input, Textarea or Checkbox from @repo/ui." }],
      },
    })
  }

  entries.push(machineRules([...TS_FILES, ...(vibeParser ? ["**/*.{vibe,vibex}"] : [])], root))

  if (own.length) {
    const codePlugin = createCodePlugin(root)
    if (tsPlugin?.parser && isEslintParser(tsPlugin.parser)) {
      entries.push({ files: own, ignores: ["**/*.{vibe,vibex}"], languageOptions: { parser: createGuardedParser(tsPlugin.parser) } })
    }
    if (vibeParser) {
      const ownVibe = own.map((pattern) =>
        pattern.endsWith("/**") ? `${pattern}/*.{vibe,vibex}`
          : pattern.endsWith("/**/*") ? `${pattern}.{vibe,vibex}`
          : /\.\{[^}]*\}$/.test(pattern) ? pattern.replace(/\.\{[^}]*\}$/, ".{vibe,vibex}")
          : /\.[a-z]+$/i.test(pattern) ? pattern.replace(/\.[a-z]+$/i, ".{vibe,vibex}")
          : `${pattern.replace(/\/+$/, "")}/**/*.{vibe,vibex}`,
      )
      entries.push({ files: ownVibe, languageOptions: { parser: createGuardedParser(vibeParser) } })
    }
    entries.push({ files: own, plugins: { code: codePlugin }, rules: { "no-console": "error", "code/comments": ["error", { left: commented }], "code/effects": ["error", { left: scheduled }], "code/tests": "error", "code/secrets": "error", "code/hazards": "error" } })
    if (uiPackage) {
      entries.push({ files: [`${uiPackage}/src/components/**`], ignores: ["**/*.meta.tsx"], rules: { "code/comments": ["error", { jsdoc: true, left: commented }] } })
    }
  }

  entries.push(...extra)
  return withWorkspaceBarrels(entries, { root, allowExports: options.allowExports, allowImports: options.allowImports })
}
