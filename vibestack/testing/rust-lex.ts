import fs from "node:fs";
import path from "node:path";

export function rustLex(text: string) {
  const comments: [number, number][] = [];
  const code: string[] = [];
  const special = /\/\/|\/\*|(?:\b[bc]?r(#+)?)?"|'(?:\\(?:u\{[\da-fA-F_]+\}|x[\da-fA-F]{2}|.)|[^'\\\n])'/gu;
  const block = /\/\*|\*\//g;
  let last = 0;
  for (let match; (match = special.exec(text));) {
    const start = match.index;
    const token = match[0];
    let end = special.lastIndex;
    if (token === "//") {
      const newline = text.indexOf("\n", end);
      end = newline < 0 ? text.length : newline;
      comments.push([start, end]);
    } else if (token === "/*") {
      block.lastIndex = end;
      let depth = 1;
      while (depth > 0) {
        const nested = block.exec(text);
        if (!nested) { end = text.length; break; }
        depth += nested[0] === "/*" ? 1 : -1;
        end = block.lastIndex;
      }
      comments.push([start, end]);
    } else if (token === '"') {
      while (end < text.length) {
        const ch = text[end++];
        if (ch === "\\") end++;
        else if (ch === '"') break;
      }
    } else if (!token.startsWith("'")) {
      const delimiter = '"' + (match[1] ?? "");
      const close = text.indexOf(delimiter, end);
      end = close < 0 ? text.length : close + delimiter.length;
    }
    code.push(text.slice(last, start), text.slice(start, end).replace(/[^\r\n]/g, " "));
    last = special.lastIndex = end;
  }
  code.push(text.slice(last));
  return { comments, code: code.join("").split("\n") };
}

export const rustCodeLines = (text: string) => rustLex(text).code;

// eslint-disable-next-line no-control-regex
export function rustLexText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function rustLexSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

export function rustPathLiteral(text: string): string | undefined {
  const literal = /^\s*(?:r(#*))?"([^"\r\n]+)"\1\s*,?\s*[)\]}]/.exec(rustLexText(text));
  if (!literal) return undefined;
  const value = rustLexText(literal[2]!);
  if (literal[1] !== undefined) return value;
  if (value.replaceAll("\\\\", "").includes("\\")) return undefined;
  return value.replaceAll("\\\\", "\\");
}

export function* rustModules(file: string, raw: string, code = rustCodeLines(raw).join("\n")) {
  const dir = path.dirname(file);
  const stem = path.basename(file, ".rs");
  const integration = path.basename(dir) === "tests" && fs.existsSync(path.join(dir, "..", "Cargo.toml"));
  const bases = integration || ["main", "lib", "mod"].includes(stem) ? [dir] : [path.join(dir, stem), dir];
  for (const match of code.matchAll(/^[ \t]*(?:#\s*\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+(?:r#)?([A-Za-z_]\w*)\s*;/gm)) {
    const name = match[1]!;
    const override = /#\s*\[\s*path\s*=/.exec(match[0]);
    if (override) {
      const literal = rustPathLiteral(raw.slice(match.index + override.index + override[0].length));
      yield { name, candidates: literal ? [path.resolve(dir, literal)] : [], explicit: true };
    } else {
      yield { name, candidates: bases.flatMap((base) => [path.join(base, name + ".rs"), path.join(base, name, "mod.rs")]), explicit: false };
    }
  }
}

export function rustTestModule(file: string) {
  let crate = path.dirname(file);
  while (!fs.existsSync(path.join(crate, "Cargo.toml"))) {
    if (crate === path.dirname(crate) || fs.existsSync(path.join(crate, ".git"))) return undefined;
    crate = path.dirname(crate);
  }
  const relative = path.relative(crate, file).split(path.sep).join("/");
  const source = /^(src(?:\/bin\/[^/]+)?|tests\/[^/]+)\/(.+)\.rs$/.exec(relative);
  if (!source || /^(?:main|lib|bin\/[^/]+)$/.test(source[2]!)) return undefined;
  const directory = path.join(crate, source[1]!);
  const parentDir = path.dirname(directory);
  const integration = path.basename(parentDir) === "tests";
  const entries = (integration ? ["main.rs"] : ["lib.rs", "main.rs"]).map((name) => path.join(directory, name)).filter((entry) => fs.existsSync(entry));
  if (integration && fs.existsSync(parentDir)) {
    for (const sibling of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (sibling.isFile() && sibling.name.endsWith(".rs")) entries.push(path.join(parentDir, sibling.name));
    }
  }
  const matches: { entry: string; prefix: string; ambiguous: boolean }[] = [];
  for (const entry of entries) {
    let current = entry;
    let ambiguous = false;
    const prefix: string[] = [];
    const visited = new Set<string>();
    while (!visited.has(current)) {
      visited.add(current);
      const modules = [...rustModules(current, fs.readFileSync(current, "utf8"))];
      let parent: string | undefined;
      for (const { name, candidates } of modules) {
        const candidate = candidates.find((p) => fs.existsSync(p));
        if (!candidate) continue;
        const base = path.basename(candidate) === "mod.rs" ? path.dirname(candidate) : candidate.slice(0, -3);
        const ancestor = file.startsWith(base + path.sep) && base.startsWith(path.dirname(entry) + path.sep);
        if (candidate !== file && !ancestor) continue;
        ambiguous ||= modules.some((other) => other.name === name && !other.candidates.includes(candidate));
        prefix.push(name);
        if (candidate === file) {
          matches.push({ entry, prefix: prefix.join("::") + "::", ambiguous });
          break;
        }
        parent = candidate;
        break;
      }
      if (!parent) break;
      current = parent;
    }
  }
  const first = matches[0];
  if (first) return { ...first, entries: matches.map((match) => match.entry), ambiguous: first.ambiguous || matches.length > 1 };
  return entries.length && !integration
    ? { entry: entries[0]!, entries, ambiguous: false, prefix: source[2]!.replace(/[\\/]mod$/, "").replaceAll("/", "::") + "::" }
    : undefined;
}

interface RustInclude {
  path: string;
  manifest: boolean;
  source: boolean;
}

export function rustIncludes(text: string, code?: string): (RustInclude | undefined)[] {
  text = rustLexSource(text);
  if (!text.includes("include") && !text.includes("path")) return [];
  const files: (RustInclude | undefined)[] = [];
  const source = rustLexSource(code ?? rustCodeLines(text).join("\n"));
  if (source.includes("path")) {
    let depth = 0;
    for (const attr of source.matchAll(/[{}]|#\s*\[\s*(?:cfg_attr\s*\([^\]]*?,\s*)?path\s*=/g)) {
      if (attr[0] === "{") depth++;
      else if (attr[0] === "}") depth--;
      else {
        const literal = depth === 0 && rustPathLiteral(text.slice(attr.index + attr[0].length));
        files.push(literal ? { path: literal, manifest: false, source: true } : undefined);
      }
    }
  }
  for (const call of source.matchAll(/\binclude(_str|_bytes)?\s*!\s*[([{]/g)) {
    const expr = text.slice(call.index + call[0].length);
    const literal = rustPathLiteral(expr);
    if (literal) {
      files.push({ path: literal, manifest: false, source: !call[1] });
      continue;
    }
    const cargo = /^\s*concat!\s*\(\s*env!\s*\(\s*"CARGO_MANIFEST_DIR"\s*\)\s*,\s*"\/([^"\\\r\n]+)"\s*,?\s*\)\s*,?\s*[)\]}]/.exec(expr);
    files.push(cargo ? { path: cargo[1]!, manifest: true, source: !call[1] } : undefined);
  }
  return files;
}

export function resolveRustInclude(root: string, file: string, include: RustInclude | undefined): string | undefined {
  if (!include) return undefined;
  let dir = path.dirname(file);
  if (include.manifest) {
    while (!fs.existsSync(path.join(dir, "Cargo.toml"))) {
      if (dir === root || dir === path.dirname(dir)) return undefined;
      dir = path.dirname(dir);
    }
  }
  const asset = path.resolve(dir, include.path);
  const rel = path.relative(root, asset);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return undefined;
  try {
    if (!fs.statSync(asset, { throwIfNoEntry: false })?.isFile()) return undefined;
    const raw = path.isAbsolute(include.path) ? include.path : `${dir}${path.sep}${include.path}`;
    return fs.realpathSync.native(raw) === path.resolve(fs.realpathSync.native(root), rel) ? asset : undefined;
  } catch {
    return undefined;
  }
}

interface RustUse {
  path: string[];
  name: string;
  line: number;
}

export function rustPaths(code: string, qualified: boolean): RustUse[] {
  const source = rustLexSource(code).replace(/\br#(?=[A-Za-z_])/g, "");
  const uses: RustUse[] = [];
  let line = 1;
  let offset = 0;
  for (const match of source.matchAll(/\b(?:use|extern\s+crate)\s+([^;]+);/g)) {
    while (offset < match.index) if (source[offset++] === "\n") line++;
    const tokens = match[1]!.match(/[A-Za-z_]\w*|[*{},]/g) ?? [];
    const prefixes: number[] = [];
    const path: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token === "{") prefixes.push(path.length);
      else if (token === "}") path.length = prefixes.pop() ?? 0;
      else if (token === ",") path.length = prefixes.at(-1) ?? 0;
      else {
        if (token !== "self" || !path.length) path.push(token);
        const next = tokens[i + 1];
        if (next && next !== "as" && next !== "," && next !== "}") continue;
        const name = next === "as" ? tokens[i += 2] : path.at(-1);
        if (name) uses.push({ path: [...path], line, name });
      }
    }
  }
  if (!qualified) return uses;
  const withoutImports = source.replace(/\b(?:use|extern\s+crate)\s+[^;]+;/g, (m) => m.replace(/[^\n]/g, " "));
  line = 1;
  offset = 0;
  for (const match of withoutImports.matchAll(/\b[A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)+/g)) {
    while (offset < match.index) if (source[offset++] === "\n") line++;
    const parts = match[0].split(/\s*::\s*/);
    uses.push({ path: parts, name: parts.at(-1)!, line });
  }
  return uses;
}
