import fs from "node:fs";
import path from "node:path";
import { isExcludedSpecPath, loadConfig } from "./config.ts";
import { BUILTINS, LIST_HELPERS } from "./gen/print.ts";
import { plainText, scanSpec } from "./scan.ts";
import type { Input } from "./action.ts";

/** `defs` are the rule's top-level definitions and types; `locals` the names it binds inside a definition (`val x = …` in a body). */
export interface Rule { key: string; story: string; line: number; prose: string; code: string; defs: string[]; locals: string[] }
/** A rule's own heading, without its story. */
export const heading = (rule: Rule) => rule.key.slice(rule.story.length + 3);
/** A `##` heading: a story or another group of rules. Its prose is the text between the heading and its first rule. */
export interface Story { title: string; line: number; prose: string }
/**
 * One `import` of another spec: `import m.*` (star), `import m.x` (names), `import m as A` (alias), or `import m`,
 * whose names are reached only as `m::x`.
 */
export interface Import { module: string; alias?: string; star: boolean; names: string[] }
export interface SpecReference { target: string; line: number }
/**
 * A value of a kind's record type that a spec declares, `pure val holdRoute: Endpoint = …`: its name, the type as the
 * spec writes it, and the line it starts on. Its lines are held back from the spec's own module (`Spec.held`).
 */
export interface Instance { name: string; type: string; line: number }
interface SpecImport extends Import { target?: string; line: number; column: number; pathLine?: number; pathColumn?: number; pathLength?: number }
const importSources = new WeakMap<Spec, SpecImport[]>();
/**
 * `tangled` is `qnt` before the list helpers were expanded, to map Quint's columns back. `code` is `qnt` as Quint reads
 * it (`codeOf`): what decides a run of Quint on `qnt`, whatever its prose, comments and layout.
 */
export interface Spec {
  name: string; file: string; preamble: string; references: SpecReference[]; links: string[]; rules: Rule[]; stories: Story[]; imports: string[]; uses: Import[]; qnt: string; tangled: string; code: string; builtins: string[];
  /** The kinds it imports, the instances of them it declares, and their Quint, each line where the spec has it and every other line empty: what gen/kinds.ts checks, and the spec's own module never holds. */
  kinds: Import[]; instances: Instance[]; held: string;
}
/**
 * Whether a spec is a kind: a library of record types and the rules their instances must meet, under kinds/ in the
 * project or in std/, or std/machine.md, which says what a machine is to them. Quint evaluates a kind's rules on each
 * instance (gen/kinds.ts); nothing translates one, so it may use Quint a spec may not: tuples, sets of records.
 */
export const isKind = (spec: Pick<Spec, "name" | "file">) => spec.name.startsWith("kinds__") || (isStd(spec.file) && (spec.name === "machine" || spec.name === "everything__plugin"));
/** Which lines of a spec are Quint, by their index. */
const quintLines = new WeakMap<Spec, boolean[]>();
const specIndexCache = new WeakMap<Spec[], Map<string, Spec>>();
function specIndex(specs: Spec[]): Map<string, Spec> {
  let index = specIndexCache.get(specs);
  if (!index) {
    index = new Map(specs.map((s) => [s.name, s]));
    specIndexCache.set(specs, index);
  }
  return index;
}
/** The Quint a spec's module reads, its own and that of each module it imports, by the name each has in gen/. */
export function modules(spec: Spec, specs: Spec[], into: Record<string, Input> = {}): Record<string, Input> {
  const byName = specIndex(specs);
  const add = (s: Spec) => {
    const file = `${s.name}.qnt`;
    if (Object.hasOwn(into, file)) return;
    into[file] = { text: s.qnt, key: s.code };
    for (const name of s.imports) add(byName.get(name)!);
  };
  add(spec);
  return into;
}

/** The specs that ship with the tools (std/net.md); a spec imports one as it would one of its own. */
const PACKAGE = import.meta.dirname;
export const isStd = (file: string) => file.startsWith("std/");
/** Where a spec's file, or its proof file, is: in the project, or in the package for a spec from std/. */
export const located = (root: string, file: string) => path.join(isStd(file) ? PACKAGE : root, file);

/** Why a name cannot name a spec, or undefined if it can. */
export function badSpecName(name: string): string | undefined {
  if (!/^[a-z][A-Za-z0-9]*$/.test(name)) return `a spec's file name becomes a module name, so it must look like \`order.md\` or \`orderBook.md\``;
}

/** The relative path gives a unique module name; a nested index names its directory. */
export function specName(file: string, specDir = "spec"): string {
  // `./spec//order.md`, `spec/./order.md` and a `specDir` spelled `./spec/` name the same
  // spec as `spec/order.md`; empty and `.` segments are spelling, not name parts.
  const clean = (value: string) => value.replaceAll("\\", "/").split("/").filter((segment) => segment !== "" && segment !== ".").join("/");
  const normalized = clean(file);
  const dir = clean(specDir);
  const stripped = normalized.startsWith("std/") ? normalized.slice(4)
    : dir && normalized.startsWith(`${dir}/`) ? normalized.slice(dir.length + 1)
    : normalized.replace(/^spec\//, "");
  const parts = stripped.replace(/\.md$/, "").split("/");
  for (const part of parts) {
    const bad = badSpecName(part);
    if (bad) throw new Error(`${file}: ${bad}`);
  }
  if (parts.length > 1 && parts.at(-1) === "index") parts.pop();
  return parts.join("__");
}

/**
 * A spec is Markdown. `##` starts a story (or any grouping), `###` starts a
 * rule, and the ```quint blocks under a rule are its formal half. Tangling
 * keeps every line on its own line number, so Quint errors point into the
 * Markdown file. A fence of any other kind is prose; scan.ts reads the fences.
 */
export function parseSpec(root: string, file: string, text = fs.readFileSync(located(root, file), "utf8"), specDir = "spec"): Spec {
  return parseSpecInternal(root, file, text, specDir, false);
}

function parseSpecInternal(root: string, file: string, text = fs.readFileSync(located(root, file), "utf8"), specDir = "spec", deferFinish = false): Spec {
  const name = specName(file, specDir);
  const rules: Rule[] = [];
  const stories: Story[] = [];
  const storyByTitle = new Map<string, Story>();
  const ruleKeys = new Set<string>();
  const qnt: string[] = [];
  const written: boolean[] = [];
  const references: SpecReference[] = [];
  let preamble = "";
  let story: Story | undefined;
  let rule: Rule | undefined;
  // Whether a quint block is open, and its Quint so far, to check that no comment or string runs on past its end.
  let quint = false;
  let block = "";
  // How deeply the Quint so far nests in brackets of any kind, carried from block to block.
  let depth = 0;
  /**
   * Record the definitions of a finished block. Quint lets a body open with `val x = …` and no brace, so a definition
   * at depth 0 counts as a local of the one above it when it is indented further than that one. A misread the other
   * way would hide a dependency from review; `gen` refuses one by comparing with the names Quint declares.
   */
  const declare = (text: string, r: Rule, mask: Uint8Array) => {
    let at = 0;
    let top: number | undefined;
    for (const line of text.split("\n")) {
      const indent = line.length - line.trimStart().length;
      const def = line.match(/^\s*(?:pure\s+)?(def|val|type|const)\s+(\w+)/);
      if (def && (mask[at + indent] & SCAN_CODE)) {
        // A type, or the `const` of an opaque function, is never local.
        if (def[1] === "type" || def[1] === "const" || (depth === 0 && (top === undefined || indent <= top))) { r.defs.push(def[2]); if (depth === 0) top = indent; }
        else r.locals.push(def[2]);
      }
      for (let i = 0; i < line.length; i++) if (mask[at + i] & SCAN_CODE) depth += "([{".includes(line[i]) ? 1 : ")]}".includes(line[i]) ? -1 : 0;
      depth = Math.max(depth, 0);
      at += line.length + 1;
    }
  };
  // Quint and Markdown may not agree on where a line ends at an odd line break, and prose could then end a comment early.
  scanSpec(plainText(file, text)).forEach(({ text, kind }, i) => {
    if (!story && !rule && kind !== "story" && kind !== "rule") preamble += text + "\n";
    if (kind === "quint") {
      block += text + "\n";
      rule!.code += text + "\n";
      qnt.push(text);
      written[i] = true;
      return;
    }
    if (kind === "close" && quint) {
      // Prose is tangled as `//` comments, which is only safe if no comment or string runs on into it from the code.
      const scanned = scan(block);
      if (scanned.mode) throw new Error(`${file}:${i + 1}: a ${scanned.mode === '"' ? "string" : "comment"} is still open at the end of this quint block; close it inside the block`);
      declare(block, rule!, scanned.mask);
      quint = false;
      block = "";
    } else if (kind === "open quint") {
      if (!rule) throw new Error(`${file}:${i + 1}: a quint block must sit under a ### rule`);
      quint = true;
    } else if (kind === "story") {
      story = { title: text.slice(3).trim(), line: i + 1, prose: "" };
      // The ledger records a story under its title, so a second one would share its entry.
      const twin = storyByTitle.get(story.title);
      if (twin) throw new Error(`${file}:${i + 1}: duplicate story "${story.title}" (also at line ${twin.line}); give each ## heading its own title`);
      storyByTitle.set(story.title, story);
      stories.push(story);
      rule = undefined;
    } else if (kind === "rule") {
      rule = { key: `${story?.title ?? ""} / ${text.slice(4).trim()}`, story: story?.title ?? "", line: i + 1, prose: "", code: "", defs: [], locals: [] };
      if (ruleKeys.has(rule.key)) throw new Error(`${file}:${i + 1}: duplicate rule "${rule.key}"`);
      ruleKeys.add(rule.key);
      rules.push(rule);
    } else if (kind === "prose" || kind === "fenced") {
      if (kind === "prose") {
        const prose = text.replace(/(`+).*?\1/g, "");
        for (const link of prose.matchAll(/(?<!!)\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)/g)) {
          const target = link[1] ?? link[2];
          if (!/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target) && (target.endsWith("/") || /\.md(?:[?#]|$)/.test(target) || !path.posix.extname(target)))
            references.push({ target, line: i + 1 });
        }
      }
      if (rule) rule.prose += text + "\n";
      else if (story) story.prose += text + "\n";
    }
    qnt.push(i === 0 ? `module ${name} { // ${text}` : text ? `// ${text}` : "");
  });
  if (quint) {
    const scanned = scan(block);
    if (scanned.mode) throw new Error(`${file}: a quint block is never closed, and a comment or string in it is still open`);
    declare(block, rule!, scanned.mask);
  }
  const tangled = qnt.join("\n");
  // The tangler's own names (expandListHelpers, expandBuiltins) tell the translator what a fold or a call stands for.
  const scannedTangled = scan(tangled);
  for (const m of tangled.matchAll(/\bstd_/g)) {
    if (scannedTangled.mask[m.index] & SCAN_CODE) {
      let line = 1;
      for (let j = tangled.indexOf("\n"); j >= 0 && j < m.index; j = tangled.indexOf("\n", j + 1)) line++;
      throw new Error(`${file}:${line}: a name beginning std_ is reserved for generated collection operations`);
    }
  }
  try {
    const sources = importsOf(tangled, scannedTangled);
    const spec: Spec = { name, file, preamble, references, links: [], rules, stories, imports: sources.map((i) => i.module), uses: sources, qnt: "", tangled, code: "", builtins: [], kinds: [], instances: [], held: "" };
    if (!deferFinish) finish(spec, tangled);
    importSources.set(spec, sources);
    quintLines.set(spec, written);
    return spec;
  } catch (e) {
    throw new Error(`${file}:${(e as Error).message}`, { cause: e });
  }
}

/** Set what follows from a spec's final Quint: the text Quint reads, the definitions added for builtins, and its code. */
function finish(spec: Spec, text: string) {
  const expanded = expandBuiltins(expandListHelpers(text), spec.name);
  spec.qnt = expanded.text + "\n}\n";
  spec.builtins = expanded.names;
  spec.code = codeOf(spec.qnt);
}

const SCAN_CODE = 1;
const SCAN_COMMENT = 2;
const SCAN_QUOTED = 4;

/**
 * Which characters of Quint are code, as opposed to part of a string or a comment, which are comments, which are in a
 * string, its quotes included, and what is still open at the end. A string ends at its next quote: Quint's have no escapes.
 */
function scan(text: string): { mask: Uint8Array; strings: Set<number>; mode: "" | '"' | "//" | "/*" } {
  const mask = new Uint8Array(text.length);
  const strings = new Set<number>();
  let mode: "" | '"' | "//" | "/*" = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (mode === "" && ch === '"') { strings.add(i); mask[i] = SCAN_QUOTED; mode = '"'; }
    else if (mode === "" && (ch === "/" && text[i + 1] === "/")) { mask[i] = mask[i + 1] = SCAN_COMMENT; i++; mode = "//"; }
    else if (mode === "" && (ch === "/" && text[i + 1] === "*")) { mask[i] = mask[i + 1] = SCAN_COMMENT; i++; mode = "/*"; }
    else if (mode === "") mask[i] = SCAN_CODE;
    else if (mode === '"') { mask[i] = SCAN_QUOTED; if (ch === '"') mode = ""; }
    else if (mode === "//" && ch === "\n") mode = "";
    else if (mode === "//") mask[i] = SCAN_COMMENT;
    else if (mode === "/*" && (ch === "*" && text[i + 1] === "/")) { mask[i] = mask[i + 1] = SCAN_COMMENT; i++; mode = ""; }
    else if (mode === "/*") mask[i] = SCAN_COMMENT;
  }
  return { mask, strings, mode: mode === "//" ? "" : mode };
}

/**
 * Quint as Quint reads it: every comment it skips, prose included, and every run of space outside a string, as one
 * space, so that prose, comments and layout leave it the same; strings whole, and a `///` doc comment, which Quint reads.
 */
export function codeOf(text: string): string {
  const parts: string[] = [];
  let runStart = -1;
  let gap = false;
  let mode: "" | '"' | "//" | "/*" = "";
  let doc = false;
  const emit = (i: number, keep: boolean) => {
    if (keep) {
      if (runStart < 0) {
        if (gap && parts.length) parts.push(" ");
        runStart = i;
        gap = false;
      }
    } else {
      if (runStart >= 0) {
        parts.push(text.slice(runStart, i));
        runStart = -1;
      }
      gap = true;
    }
  };
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (mode === "") {
      if (c === 34) {
        mode = '"';
        emit(i, true);
      } else if (c === 47 && text.charCodeAt(i + 1) === 47) {
        doc = text.charCodeAt(i + 2) === 47;
        mode = "//";
        emit(i, doc);
        emit(i + 1, doc);
        i++;
      } else if (c === 47 && text.charCodeAt(i + 1) === 42) {
        doc = false;
        mode = "/*";
        emit(i, false);
        emit(i + 1, false);
        i++;
      } else {
        const space = c === 32 || (c >= 9 && c <= 13) || (c > 127 && /\s/.test(text[i]));
        emit(i, !space);
      }
    } else if (mode === '"') {
      emit(i, true);
      if (c === 34) mode = "";
    } else if (mode === "//") {
      if (c === 10) {
        mode = "";
        emit(i, false);
      } else {
        emit(i, doc);
      }
    } else if (c === 42 && text.charCodeAt(i + 1) === 47) {
      mode = "";
      emit(i, false);
      emit(i + 1, false);
      i++;
    } else {
      emit(i, false);
    }
  }
  if (runStart >= 0) parts.push(text.slice(runStart));
  return parts.join("");
}

/** Imports keep their positions even when whitespace or comments split the declaration. */
function importsOf(text: string, scanned = scan(text)): SpecImport[] {
  const { mask, strings } = scanned;
  const tokens: { text: string; index: number }[] = [];
  const word = /[A-Za-z_]\w*|[.*]/y;
  for (let i = 0; i < text.length; i++) {
    if (strings.has(i)) {
      let end = i + 1;
      while (end < text.length && (mask[end] & SCAN_QUOTED)) end++;
      tokens.push({ text: text.slice(i, end), index: i });
      i = end - 1;
    } else if (mask[i] & SCAN_CODE) {
      word.lastIndex = i;
      const token = word.exec(text);
      if (token) { tokens.push({ text: token[0], index: i }); i += token[0].length - 1; }
    }
  }
  let posLine = 1;
  let posOffset = 0;
  let lineStart = 0;
  const position = (offset: number) => {
    if (offset < posOffset) {
      posLine = 1;
      posOffset = 0;
      lineStart = 0;
    }
    for (let nl = text.indexOf("\n", posOffset); nl >= 0 && nl < offset; nl = text.indexOf("\n", nl + 1)) {
      posLine++;
      lineStart = nl + 1;
    }
    posOffset = offset;
    return { line: posLine, column: offset - lineStart };
  };
  return tokens.flatMap((token, i): SpecImport[] => {
    if (token.text !== "import" || !(mask[token.index] & SCAN_CODE)) return [];
    const name = tokens[i + 1];
    if (!name || !/^[A-Za-z_]\w*$/.test(name.text)) return [];
    let at = i + 2;
    let alias: string | undefined;
    let selector: string | undefined;
    if (tokens[at]?.text === ".") { selector = tokens[at + 1]?.text; at += 2; }
    else if (tokens[at]?.text === "as") { alias = tokens[at + 1]?.text; at += 2; }
    const target = tokens[at]?.text === "from" && strings.has(tokens[at + 1]?.index) ? tokens[at + 1] : undefined;
    const namePos = position(name.index);
    const point = target && position(target.index);
    return [{ module: name.text, alias, star: selector === "*", names: selector && selector !== "*" ? [selector] : [], ...namePos,
      ...(target && point ? { target: target.text.slice(1, -1), pathLine: point.line, pathColumn: point.column, pathLength: target.text.length } : {}) }];
  });
}

const LIST_HELPER_NAMES = Object.keys(LIST_HELPERS).join("|");
const HAS_LIST_HELPER = new RegExp(`\\.(?:${LIST_HELPER_NAMES})\\(`);
const LIST_HELPER_RE = new RegExp(`\\.(${LIST_HELPER_NAMES})\\(`, "g");
const HAS_BUILTIN = new RegExp(`\\.(?:${Object.keys(BUILTINS).join("|")})\\s*\\(`);

/**
 * Rewrite `xs.every(x => e)`, `.some`, `.listMap` and `.includes(v)` into Quint's
 * built-in `foldl`, in place and without moving a line (see LIST_HELPERS in
 * gen/print.ts for why). Strings and comments are left alone.
 */
export function expandListHelpers(text: string): string {
  if (!HAS_LIST_HELPER.test(text)) return text;
  const { mask } = scan(text);
  let count = 0;
  /** The line breaks of a piece of text that is dropped, so that no line moves. */
  const breaks = (s: string) => s.replace(/[^\n]/g, "");
  const expand = (from: number, to: number): string => {
    let out = "";
    let at = from;
    let pos = from;
    for (;;) {
      LIST_HELPER_RE.lastIndex = pos;
      const m = LIST_HELPER_RE.exec(text);
      if (!m || m.index >= to) break;
      const matchEnd = LIST_HELPER_RE.lastIndex;
      if (!(mask[m.index] & SCAN_CODE)) { pos = matchEnd; continue; }
      let end = matchEnd;
      for (let depth = 1; depth; end++) {
        if (end >= to) throw new Error(`${text.slice(0, m.index).split("\n").length}: no closing parenthesis for .${m[1]}(`);
        if ((mask[end] & SCAN_CODE) && text[end] === "(") depth++;
        else if ((mask[end] & SCAN_CODE) && text[end] === ")") depth--;
      }
      const arg = expand(matchEnd, end - 1);
      const n = count++;
      const acc = `std_${m[1]}_${n}`;
      const lambda = arg.match(/^(\s*(?:(\w+)|\(\s*(\w+)\s*\))\s*=>)([\s\S]*)$/);
      const item = m[1] === "includes" || !lambda ? `std_x_${n}` : (lambda[2] ?? lambda[3]);
      const body = m[1] === "includes" ? `${item} == (${arg})`
        : lambda ? breaks(lambda[1]) + lambda[4]
        : `${breaks(arg.match(/^\s*/)![0])}${arg.trim()}(${item})${breaks(arg.match(/\s*$/)![0])}`;
      out += `${text.slice(at, m.index)}.foldl(${LIST_HELPERS[m[1]].init}, (${acc}, ${item}) => ${LIST_HELPERS[m[1]].step(acc, body)})`;
      at = pos = end;
    }
    return out + text.slice(at, to);
  };
  return expand(0, text.length);
}

/**
 * Where a column Quint reports on an expanded line of `qnt` lies on the line as tangled: the same column before the
 * first rewrite, shifted after the last, and undefined inside a rewrite, where no column of the original matches.
 */
export function originalColumn(tangled: string, qnt: string, line: number, col: number): number | undefined {
  const was = tangled.split("\n")[line] ?? "";
  const is = qnt.split("\n")[line] ?? "";
  if (was === is) return col;
  let head = 0;
  while (head < was.length && head < is.length && was[head] === is[head]) head++;
  if (col < head) return col;
  let tail = 0;
  while (tail < was.length - head && tail < is.length - head && was[was.length - 1 - tail] === is[is.length - 1 - tail]) tail++;
  return col >= is.length - tail ? col - (is.length - was.length) : undefined;
}

/** Quint with every string and comment blanked out, line breaks kept. */
export const bareQuint = (text: string) => {
  const { mask } = scan(text);
  const out: string[] = [];
  let start = 0;
  let inCode = false;
  for (let i = 0; i < text.length; i++) {
    const keep = (mask[i] & SCAN_CODE) !== 0 || text.charCodeAt(i) === 10;
    if (keep !== inCode) {
      if (i > start) out.push(inCode ? text.slice(start, i) : " ".repeat(i - start));
      start = i;
      inCode = keep;
    }
  }
  if (text.length > start) out.push(inCode ? text.slice(start) : " ".repeat(text.length - start));
  return out.join("");
};

/** Expand total collection operations without moving the source lines. */
export function expandBuiltins(text: string, module: string): { text: string; names: string[] } {
  if (!HAS_BUILTIN.test(text)) return { text, names: [] };
  const { mask } = scan(text);
  const used = new Set<string>();
  const renamed = text.replace(/\.(\w+)\s*\(/g, (call, name: string, at: number) => ((mask[at] & SCAN_CODE) && Object.hasOwn(BUILTINS, name) ? (used.add(name), `.std_${name}_${module}(`) : call));
  return { text: renamed + [...used].map((n) => `\npure def std_${n}_${module}${BUILTINS[n]}`).join(""), names: [...used].map((n) => `std_${n}_${module}`) };
}

/** All Markdown sources under spec/, without reading unfinished contents. */
export function specFiles(root: string): string[] {
  const { spec: specConfig } = loadConfig(root);
  const dir = path.join(root, specConfig.dir);
  const files: string[] = [];
  const walk = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(folder, entry.name);
      const rel = path.relative(root, file).split(path.sep).join("/");
      if (isExcludedSpecPath(rel, specConfig)) continue;
      if (entry.isSymbolicLink()) throw new Error(`${rel}: specs and their directories cannot be symbolic links`);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && entry.name.endsWith(".md")) files.push(rel);
    }
  };
  if (fs.existsSync(dir)) {
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`${specConfig.dir}/: the spec directory cannot be a symbolic link`);
    walk(dir);
  }
  return files;
}

/** Every spec after its imports; text snapshots also support Studio's unpublished changes. */
export function readSpecs(root: string, texts?: Record<string, string>, ownerName?: string): Spec[] {
  const { spec: specConfig } = loadConfig(root);
  const specDir = specConfig.dir;
  const files = texts ? Object.keys(texts).filter((file) => !isExcludedSpecPath(file, specConfig)).sort() : specFiles(root);
  const available = new Set(files);
  if (!files.length) throw new Error(`there are no specs: ${path.join(root, specDir)} holds no .md file`);
  const all: Spec[] = [];
  const byFile = new Map<string, Spec>();
  const byName = new Map<string, Spec>();
  const add = (spec: Spec) => {
    if (spec.name === "machine" && !isStd(spec.file)) throw new Error(`${spec.file}: the module name machine is the tools' std/machine.md, which every kind imports; name this spec otherwise`);
    const previous = byName.get(spec.name);
    if (previous) throw new Error(`${previous.file} and ${spec.file} have the same module name ${spec.name}; keep only one`);
    all.push(spec);
    byFile.set(spec.file, spec);
    byName.set(spec.name, spec);
    return spec;
  };
  for (const file of files)
    if (ownerName === undefined || file.startsWith(`${specDir}/${ownerName}/`)) add(parseSpecInternal(root, file, texts?.[file], specDir, true));
  if (!all.length) throw new Error(`${ownerName}: no specs under ${specDir}/${ownerName}/`);
  const roots = all.slice();
  const resolveTarget = (spec: Spec, target: string, line: number, library: boolean, allowExcluded: boolean): Spec | undefined => {
    const fail = (reason: string): never => { throw new Error(`${spec.file}:${line}: ${target}: ${reason}`); };
    let link: string;
    try { link = decodeURIComponent(target.split(/[?#]/, 1)[0]); } catch { return fail("invalid path encoding"); }
    if (!link || link.includes("\\") || link.includes("\0") || path.posix.isAbsolute(link) || /^[a-z][a-z0-9+.-]*:/i.test(link)) return fail(`use a relative path within ${specDir}/`);
    const scope = isStd(spec.file) ? "std" : specDir;
    const dest = path.posix.normalize(path.posix.join(path.posix.dirname(spec.file), link)).replace(/\/$/, "");
    if (dest !== scope && !dest.startsWith(`${scope}/`)) return fail(`the target must stay within ${scope}/`);
    if (!isStd(spec.file) && isExcludedSpecPath(dest, specConfig)) {
      if (allowExcluded) return undefined;
      return fail("target is inside an excluded spec directory");
    }
    const candidates = path.posix.extname(dest) ? [dest] : [`${dest}.md`, `${dest}/index.md`];
    const found = candidates.flatMap((file) => {
      const existing = byFile.get(file);
      if (existing !== undefined) return [existing];
      return ownerName !== undefined && available.has(file) ? [add(parseSpecInternal(root, file, texts?.[file], specDir, true))] : [];
    });
    if (!found.length && (library || isStd(spec.file))) {
      // A bare sibling import may name a library shipped with the tools, after the local path was tried.
      // So may a kind shipped with them, from the project's own spec root or its kinds/ (`./kinds/owned`, `../machine`).
      const below = path.posix.relative(specDir, dest).replace(/\.md$/, "");
      const sibling = link.match(/^(?:\.\/)?([a-z][A-Za-z0-9]*)(?:\.md)?$/) ?? (isKind({ name: below.split("/").join("__"), file: `std/${below}.md` }) ? [link, below] : null);
      const bundled = isStd(spec.file) ? candidates : sibling ? [`std/${sibling[1]}.md`] : [];
      for (const file of bundled) if (fs.existsSync(located(root, file))) found.push(byFile.get(file) ?? add(parseSpecInternal(root, file, undefined, specDir, true)));
    }
    if (found.length !== 1) return fail(found.length ? "the path is ambiguous: name the .md file" : "no spec at this path (a directory needs index.md)");
    return found[0];
  };
  for (const spec of all) {
    const replacements: { line: number; column: number; length: number; value: string }[] = [];
    const imports = importSources.get(spec) ?? [];
    spec.uses = imports.map((imported) => {
      if (!imported.target) throw new Error(`${spec.file}:${imported.line}: import ${imported.module} needs a relative from path`);
      const dep = resolveTarget(spec, imported.target, imported.line, true, false)!;
      const implicitAlias = !imported.alias && !imported.star && !imported.names.length && dep.name !== imported.module ? imported.module : undefined;
      replacements.push({ line: imported.pathLine!, column: imported.pathColumn!, length: imported.pathLength!, value: JSON.stringify(`./${dep.name}`) },
        { line: imported.line, column: imported.column, length: imported.module.length, value: implicitAlias ? `${dep.name} as ${implicitAlias}` : dep.name });
      return { module: dep.name, alias: imported.alias ?? implicitAlias, star: imported.star, names: imported.names };
    });
    const lines = spec.tangled.split("\n");
    for (const { line, column, length, value } of replacements.sort((a, b) => b.line - a.line || b.column - a.column))
      lines[line - 1] = lines[line - 1].slice(0, column) + value + lines[line - 1].slice(column + length);
    // A spec that is not a kind keeps the kinds it imports and its instances of them out of its own module.
    const held = lines.map(() => "");
    const hold = (from: number, to: number) => { for (let i = from; i <= to; i++) { held[i] = lines[i]; lines[i] = ""; } };
    if (!isKind(spec)) {
      const kinds = spec.uses.filter((use) => isKind(byName.get(use.module)!));
      // Only a record type of a kind makes an instance: a value of one of its plain sums, such as `Get`, is the spec's own.
      const typed = new Map(kinds.flatMap((use) => [...bareQuint(byName.get(use.module)!.tangled).matchAll(/^\s*type\s+(\w+)\s*=\s*\{/gm)]
        .filter((type) => use.star || use.alias !== undefined || use.names.includes(type[1])).map((type) => [use.alias ? `${use.alias}::${type[1]}` : type[1], use.module] as const)));
      for (const [at, use] of spec.uses.entries()) if (kinds.includes(use)) hold(imports[at].line - 1, (imports[at].pathLine ?? imports[at].line) - 1);
      const quint = quintLines.get(spec) ?? [];
      const starts = (i: number) => (quint[i] ? lines[i].match(/^(\s*)(?:pure\s+)?(?:def|val|type|const|import)\s+(\w+)(?:\s*:\s*([\w:]+)\s*=)?/) : null);
      for (let i = 0; i < lines.length; i++) {
        const start = starts(i);
        if (!start || !/^\s*pure\s+val\s/.test(lines[i]) || !typed.has(start[3])) continue;
        let end = i;
        while (quint[end + 1] && !((starts(end + 1)?.[1].length ?? Infinity) <= start[1].length)) end++;
        spec.instances.push({ name: start[2], type: start[3], line: i + 1 });
        hold(i, end);
        i = end;
      }
      spec.kinds = kinds;
      spec.uses = spec.uses.filter((use) => !kinds.includes(use));
      spec.held = held.join("\n");
    }
    spec.imports = spec.uses.map((i) => i.module);
    try {
      finish(spec, replacements.length || spec.kinds.length ? lines.join("\n") : spec.tangled);
    } catch (e) {
      throw new Error(`${spec.file}:${(e as Error).message}`, { cause: e });
    }
    spec.links = [...new Set(spec.references.flatMap(({ target, line }) => {
      const targetSpec = resolveTarget(spec, target, line, false, true);
      return targetSpec ? [targetSpec.file] : [];
    }))];
  }
  const ordered: Spec[] = [];
  const visited = new Set<Spec>();
  const trail: string[] = [];
  const inTrail = new Set<string>();
  const visit = (spec: Spec) => {
    if (visited.has(spec)) return;
    if (inTrail.has(spec.name)) throw new Error(`specs import each other in a circle: ${[...trail, spec.name].join(" -> ")}`);
    trail.push(spec.name);
    inTrail.add(spec.name);
    for (const name of [...spec.imports, ...spec.kinds.map((kind) => kind.module)]) visit(byName.get(name)!);
    inTrail.delete(spec.name);
    trail.pop();
    visited.add(spec);
    ordered.push(spec);
  };
  roots.forEach(visit);
  const ownersAndImports = ordered.length;
  all.slice(roots.length).forEach(visit);
  return ownerName === undefined ? ordered : ordered.slice(0, ownersAndImports);
}
