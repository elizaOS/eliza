import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../../config.ts";
import { Worker } from "node:worker_threads";
import { specName } from "../../parse.ts";
import { escapeRegex } from "../../run.ts";
import type { ComponentIndex } from "../../stories/emit.ts";
import { codeDirs, short, type Citation } from "../../util.ts";
import { itemsOf, outlineOf, ruleKey, storyKey } from "./markdown.ts";

export type RuleRole =
  | "domain"
  | "transition"
  | "always"
  | "step"
  | "sometimes"
  | "leadsTo"
  | "law"
  | "refines"
  | "helper";

export interface GraphNode {
  id: string;
  label: string;
  initial?: boolean;
  goal?: string;
  invariants: string[];
  predicate?: string;
}

export interface GraphEdge {
  id: string;
  name: string;
  from: string;
  to: string;
  guard?: string;
  guardExpr?: string;
  condition?: string;
  sender?: string;
  params: { name: string; type: string }[];
  story: string;
  ruleKey: string;
  ruleHeading: string;
  quint: string;
  liveness?: { rule: string; within?: number; fair?: string };
  selfLoop?: boolean;
}

export interface RuleMeta {
  key: string;
  story: string;
  heading: string;
  role: RuleRole;
  defs: string[];
  transition?: { name: string; from?: string; to?: string; sender?: string; guard?: string };
  exprPreview?: string;
  components: { id: string; name: string; file: string; symbols: string[] }[];
  tests: string[];
}

export interface StoryMeta {
  key: string;
  title: string;
  states: string[];
  transitions: string[];
  counts: { transitions: number; invariants: number; goals: number; steps: number; liveness: number };
  components: { id: string; name: string; file: string }[];
  tests: string[];
}

export interface SpecModelGraph {
  file: string;
  module: string;
  stateType?: string;
  stateFields: { name: string; type: string }[];
  roles: string[];
  roleType?: string;
  projectionKind: "enum" | "projected" | "topology" | "library";
  projectionLabel: string;
  statusField?: string;
  initial?: Record<string, unknown>;
  nodes: GraphNode[];
  edges: GraphEdge[];
  globalInvariants: { name: string; heading: string; expr: string; ruleKey: string }[];
  stepRules: { name: string; heading: string; ruleKey: string }[];
  goals: { name: string; heading: string; expr: string; ruleKey: string }[];
  stories: Record<string, StoryMeta>;
  rules: Record<string, RuleMeta>;
  components: { id: string; name: string; file: string }[];
  imports: string[];
}

export interface SimResult {
  available: boolean;
  module: string;
  state?: unknown;
  initial?: unknown;
  inv?: boolean;
  activeNode?: string;
  enabledEvents?: { name: string; allowed: boolean; sender?: string; sampleEvent?: Record<string, unknown> }[];
  error?: string;
}

interface ParsedDef {
  name: string;
  params: { name: string; type: string }[];
  returnType?: string;
  body: string;
  story: string;
  ruleKey: string;
  ruleHeading: string;
  quint: string;
}

interface ParsedVal {
  name: string;
  type?: string;
  body: string;
  story: string;
  ruleKey: string;
  ruleHeading: string;
}

interface ParsedType {
  name: string;
  body: string;
  ruleKey: string;
}

interface ParsedRuleBlock {
  story: string;
  storyKey: string;
  heading: string;
  key: string;
  quint: string;
  defs: string[];
}

interface ParsedSpecData {
  imports: string[];
  types: ParsedType[];
  enums: Map<string, string[]>;
  records: Map<string, { name: string; type: string }[]>;
  vals: ParsedVal[];
  defs: ParsedDef[];
  fairs: Map<string, string>;
  withins: Map<string, number>;
  ruleBlocks: ParsedRuleBlock[];
}

const LIFECYCLE_FIELDS = new Set(["status", "mode", "state", "phase", "stage", "job", "lifecycle"]);
const PRIMARY_BOOL_FIELDS = ["online", "connected", "active", "open", "enabled", "ready"];
const PRIMARY_LIST_FIELDS = ["pending", "queue", "queued", "items", "tasks", "messages", "net", "events"];

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
const normSpec = (s: string) => s.replace(/^\.\//, "");

/**
 * The directory of the spec tree the check reads, from the project root: `spec/`, or the project's `spec.dir`. Each owner's
 * specs are in it (SPEC.md, "One spec tree"). A configuration that cannot be read is the check's to report. @throws {never}
 */
export function specDirOf(root: string): string {
  try {
    return loadConfig(root).spec.dir;
  } catch {
    return "spec";
  }
}

function safeModuleName(file: string, specDir: string): string {
  try {
    return specName(file, specDir);
  } catch {
    return path.posix.basename(file, ".md").replace(/[^A-Za-z0-9_]/g, "_") || "spec";
  }
}

function stripComments(text: string): string {
  let out = "";
  let mode: "" | '"' | "//" | "/*" = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (mode === "" && ch === '"') { mode = '"'; out += ch; }
    else if (mode === "" && ch === "/" && text[i + 1] === "/") { mode = "//"; i++; }
    else if (mode === "" && ch === "/" && text[i + 1] === "*") { mode = "/*"; i++; }
    else if (mode === "") out += ch;
    else if (mode === '"') {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) { out += text[++i]; }
      else if (ch === '"') mode = "";
    }
    else if (mode === "//" && ch === "\n") { mode = ""; out += "\n"; }
    else if (mode === "/*" && ch === "*" && text[i + 1] === "/") { mode = ""; i++; }
    else if (mode === "/*" && ch === "\n") out += "\n";
  }
  return out;
}

function skipQuotedString(text: string, openAt: number): number {
  for (let i = openAt + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") { i++; continue; }
    if (ch === '"') return i;
  }
  return text.length - 1;
}

function scanTopLevel(text: string, onTop: (index: number) => boolean | void): void {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') { i = skipQuotedString(text, i); continue; }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0 && onTop(i) === true) return;
  }
}

function splitTopLevel(text: string, sep: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let skipUntil = -1;
  scanTopLevel(text, (i) => {
    if (i < skipUntil || !text.startsWith(sep, i)) return;
    parts.push(text.slice(start, i).trim());
    skipUntil = i + sep.length;
    start = skipUntil;
  });
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function findMatching(text: string, openAt: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openAt; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') { i = skipQuotedString(text, i); continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function fieldWritten(value: string): boolean {
  return value.replace(/[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u3164\ufeff]/gu, "").trim().length > 0;
}

function parseParams(raw: string): { name: string; type: string }[] {
  if (!raw.trim()) return [];
  return splitTopLevel(raw, ",").flatMap((part) => {
    const at = part.indexOf(":");
    if (at < 0) return [];
    const name = part.slice(0, at).trim();
    const type = collapse(part.slice(at + 1));
    return fieldWritten(name) && fieldWritten(type) ? [{ name, type }] : [];
  });
}

function parseRecordFields(body: string): { name: string; type: string }[] | undefined {
  const trimmed = body.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const fields: { name: string; type: string }[] = [];
  for (const part of splitTopLevel(inner, ",")) {
    const at = part.indexOf(":");
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    const type = collapse(part.slice(at + 1));
    if (fieldWritten(name) && fieldWritten(type)) fields.push({ name, type });
  }
  return fields;
}

function parseEnumVariants(body: string): string[] | undefined {
  const parts = splitTopLevel(body, "|");
  if (parts.length < 2) return undefined;
  return parts.every((p) => /^[A-Z][A-Za-z0-9_]*$/.test(p)) ? parts : undefined;
}

function parseQuintValue(raw: string): unknown {
  const text = raw.trim();
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+$/.test(text)) return Number(text);
  if (text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1);
  if (/^[A-Z][A-Za-z0-9_]*$/.test(text)) return text;
  if (text.startsWith("List(") && text.endsWith(")")) {
    const inner = text.slice(5, -1).trim();
    return inner ? splitTopLevel(inner, ",").map(parseQuintValue) : [];
  }
  if (text.startsWith("Set(") && text.endsWith(")")) {
    const inner = text.slice(4, -1).trim();
    return inner ? splitTopLevel(inner, ",").map(parseQuintValue) : [];
  }
  if (text.startsWith("{") && text.endsWith("}")) {
    const obj: Record<string, unknown> = {};
    for (const part of splitTopLevel(text.slice(1, -1), ",")) {
      const at = part.indexOf(":");
      if (at < 0) continue;
      const key = part.slice(0, at).trim();
      const val = part.slice(at + 1).trim();
      if (key) obj[key] = parseQuintValue(val);
    }
    return obj;
  }
  return text;
}

function splitDeclarations(code: string): string[] {
  const clean = stripComments(code);
  const lines = clean.split("\n");
  const chunks: string[] = [];
  let current: string[] = [];
  let depth = 0;
  let baseIndent: number | undefined;
  const startsDecl = /^\s*(?:import\s+|type\s+|const\s+|(?:pure\s+)?(?:def|val)\s+)/;
  for (const line of lines) {
    const indent = line.length - line.trimStart().length;
    if (depth === 0 && startsDecl.test(line) && (baseIndent === undefined || indent <= baseIndent)) {
      if (current.length) chunks.push(current.join("\n").trim());
      current = [line];
      baseIndent = indent;
    } else if (current.length || line.trim()) {
      current.push(line);
    }
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') { i = skipQuotedString(line, i); continue; }
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    }
  }
  if (current.length) chunks.push(current.join("\n").trim());
  return chunks.filter(Boolean);
}

function parseDeclChunk(chunk: string, block: ParsedRuleBlock, out: ParsedSpecData) {
  const imp = chunk.match(/^import\s+([A-Za-z_]\w*)/);
  if (imp) {
    if (!out.imports.includes(imp[1])) out.imports.push(imp[1]);
    return;
  }
  const typeMatch = chunk.match(/^type\s+([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/);
  if (typeMatch) {
    const [, name, body] = typeMatch;
    block.defs.push(name);
    out.types.push({ name, body: body.trim(), ruleKey: block.key });
    const variants = parseEnumVariants(body);
    if (variants) out.enums.set(name, variants);
    const fields = parseRecordFields(body);
    if (fields) out.records.set(name, fields);
    return;
  }
  const constMatch = chunk.match(/^const\s+([A-Za-z_]\w*)\s*:/);
  if (constMatch) {
    block.defs.push(constMatch[1]);
    return;
  }
  const valMatch = chunk.match(/^(?:pure\s+)?val\s+([A-Za-z_]\w*)(?:\s*:\s*([^=]+?))?\s*=\s*([\s\S]+)$/);
  if (valMatch) {
    const [, name, type, body] = valMatch;
    block.defs.push(name);
    out.vals.push({ name, type: type?.trim(), body: body.trim(), story: block.story, ruleKey: block.key, ruleHeading: block.heading });
    if (name.startsWith("fair_")) out.fairs.set(name.slice(5), body.trim().replace(/^"|"$/g, ""));
    if (name.startsWith("within_")) {
      const n = Number(body.trim());
      if (Number.isFinite(n)) out.withins.set(name.slice(7), n);
    }
    return;
  }
  const defHead = chunk.match(/^(?:pure\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
  if (!defHead) return;
  const openParen = chunk.indexOf("(", defHead.index);
  const closeParen = findMatching(chunk, openParen, "(", ")");
  if (closeParen < 0) return;
  const name = defHead[1];
  const params = parseParams(chunk.slice(openParen + 1, closeParen));
  const rest = chunk.slice(closeParen + 1);
  const eqAt = rest.indexOf("=");
  if (eqAt < 0) return;
  const retRaw = rest.slice(0, eqAt).trim();
  const returnType = retRaw.startsWith(":") ? collapse(retRaw.slice(1)) : undefined;
  const body = rest.slice(eqAt + 1).trim();
  block.defs.push(name);
  out.defs.push({ name, params, returnType, body, story: block.story, ruleKey: block.key, ruleHeading: block.heading, quint: chunk });
}

function parseSpecMarkdown(file: string, text: string): { outline: ReturnType<typeof outlineOf>; parsed: ParsedSpecData } {
  const outline = outlineOf(file, text);
  const parsed: ParsedSpecData = {
    imports: [], types: [], enums: new Map(), records: new Map(),
    vals: [], defs: [], fairs: new Map(), withins: new Map(), ruleBlocks: [],
  };
  for (const story of outline.stories) {
    const sTitle = story.title.trim();
    const sKey = storyKey(sTitle);
    for (const rule of story.rules) {
      const rHeading = rule.title.trim();
      const rKey = ruleKey(sTitle, rHeading);
      const quint = itemsOf(rule.body).filter((i) => i.quint).map((i) => i.text).join("\n\n");
      const block: ParsedRuleBlock = { story: sTitle, storyKey: sKey, heading: rHeading, key: rKey, quint, defs: [] };
      parsed.ruleBlocks.push(block);
      if (!quint) continue;
      for (const chunk of splitDeclarations(quint)) parseDeclChunk(chunk, block, parsed);
    }
  }
  return { outline, parsed };
}

function extractSender(guardBody: string | undefined, roles: string[]): string | undefined {
  if (!guardBody) return undefined;
  const eq = guardBody.match(/\bby\s*==\s*([A-Z][A-Za-z0-9_]*)\b/);
  if (eq && (!roles.length || roles.includes(eq[1]))) return eq[1];
  return undefined;
}

function extractFromStates(guardBody: string | undefined, stateParam: string, statusField: string, variants: string[]): string[] | undefined {
  if (!guardBody) return undefined;
  const escaped = `${escapeRegex(stateParam)}\\.${escapeRegex(statusField)}`;
  const eqMatches = [...guardBody.matchAll(new RegExp(`\\b${escaped}\\s*==\\s*([A-Z][A-Za-z0-9_]*)\\b`, "g"))]
    .map((m) => m[1]).filter((v) => variants.includes(v));
  const neqMatches = [...guardBody.matchAll(new RegExp(`\\b${escaped}\\s*!=\\s*([A-Z][A-Za-z0-9_]*)\\b`, "g"))]
    .map((m) => m[1]).filter((v) => variants.includes(v));
  if (eqMatches.length) {
    const isNegated = new RegExp(`not\\s*\\([^)]*\\b${escaped}\\s*==`).test(guardBody);
    if (!isNegated) return [...new Set(eqMatches)];
  }
  if (neqMatches.length) {
    const blocked = new Set(neqMatches);
    const allowed = variants.filter((v) => !blocked.has(v));
    if (allowed.length) return allowed;
  }
  return undefined;
}

function parseIfExpr(expr: string): { cond: string; thenBranch: string; elseBranch: string } | undefined {
  const trimmed = expr.trim();
  if (!trimmed.startsWith("if")) return undefined;
  const open = trimmed.indexOf("(");
  if (open < 0) return undefined;
  const close = findMatching(trimmed, open, "(", ")");
  if (close < 0) return undefined;
  const cond = collapse(trimmed.slice(open + 1, close));
  const rest = trimmed.slice(close + 1).trim();
  let elseAt = -1;
  scanTopLevel(rest, (i) => {
    if (rest.startsWith("else", i) && (i === 0 || /\W/.test(rest[i - 1])) && (i + 4 >= rest.length || /\W/.test(rest[i + 4]))) {
      elseAt = i;
      return true;
    }
  });
  if (elseAt < 0) return undefined;
  return { cond, thenBranch: rest.slice(0, elseAt).trim(), elseBranch: rest.slice(elseAt + 4).trim() };
}

function extractFieldExpr(body: string, field: string): string | undefined {
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "{") continue;
    const close = findMatching(body, i, "{", "}");
    const inner = body.slice(i + 1, close > i ? close : body.length);
    for (const part of splitTopLevel(inner, ",")) {
      const at = part.indexOf(":");
      if (at < 0) continue;
      if (part.slice(0, at).trim() === field) return part.slice(at + 1).trim();
    }
  }
  return undefined;
}

function extractTargetBranches(body: string, statusField: string, variants: string[], enumParam?: string): { to: string; condition?: string; isParam?: boolean }[] {
  const trimmed = body.trim();
  const topIf = parseIfExpr(trimmed);
  if (topIf) {
    const yes = extractTargetBranches(topIf.thenBranch, statusField, variants, enumParam)
      .map((b) => ({ ...b, condition: b.condition ? `${topIf.cond} and ${b.condition}` : topIf.cond }));
    const no = extractTargetBranches(topIf.elseBranch, statusField, variants, enumParam)
      .map((b) => ({ ...b, condition: b.condition ? `not(${topIf.cond}) and ${b.condition}` : `not(${topIf.cond})` }));
    return [...yes, ...no];
  }
  const value = extractFieldExpr(trimmed, statusField);
  if (!value) return [{ to: "__SELF__" }];
  const valIf = parseIfExpr(value);
  if (valIf) {
    const out: { to: string; condition?: string }[] = [];
    const t = valIf.thenBranch.trim();
    const e = valIf.elseBranch.trim();
    if (variants.includes(t)) out.push({ to: t, condition: valIf.cond });
    if (variants.includes(e)) out.push({ to: e, condition: `not(${valIf.cond})` });
    return out.length ? out : [{ to: "__SELF__" }];
  }
  const clean = value.trim();
  if (variants.includes(clean)) return [{ to: clean }];
  if (enumParam && clean === enumParam) return [{ to: "__PARAM__", isParam: true }];
  return [{ to: "__SELF__" }];
}

function extractScopedStates(expr: string, statusField: string, variants: string[]): string[] {
  const impliesAt = expr.indexOf("implies");
  if (impliesAt < 0) return [];
  const lhs = expr.slice(0, impliesAt);
  const found = [...lhs.matchAll(new RegExp(`\\.${escapeRegex(statusField)}\\s*==\\s*([A-Z][A-Za-z0-9_]*)\\b`, "g"))]
    .map((m) => m[1]).filter((v) => variants.includes(v));
  return [...new Set(found)];
}

interface ProjectionContext {
  parsed: ParsedSpecData;
  initialObj: Record<string, unknown> | undefined;
  transitions: ParsedDef[];
  guards: Map<string, ParsedDef>;
  roles: string[];
}

interface ProjectionOutput {
  nodes: GraphNode[];
  edges: GraphEdge[];
  globalInvariants: SpecModelGraph["globalInvariants"];
  goals: SpecModelGraph["goals"];
  projectionLabel: string;
}

function collectGoals(
  defs: ParsedDef[],
  nodeMap?: Map<string, GraphNode>,
  targetOf?: (expr: string) => { id: string; exact: boolean } | undefined,
): SpecModelGraph["goals"] {
  const goals: SpecModelGraph["goals"] = [];
  for (const def of defs) {
    if (!/^sometimes[A-Z]/.test(def.name)) continue;
    const expr = collapse(def.body);
    goals.push({ name: def.name, heading: def.ruleHeading, expr, ruleKey: def.ruleKey });
    const hit = nodeMap && targetOf ? targetOf(expr) : undefined;
    if (hit && nodeMap?.has(hit.id) && (hit.exact || !nodeMap.get(hit.id)!.goal)) {
      nodeMap.get(hit.id)!.goal = def.ruleHeading;
    }
  }
  return goals;
}

function makeEdge(
  tr: ParsedDef,
  guardDef: ParsedDef | undefined,
  roles: string[],
  from: string,
  to: string,
  extra?: { idSuffix?: string; condition?: string; liveness?: GraphEdge["liveness"] },
): GraphEdge {
  const guardExpr = guardDef ? collapse(guardDef.body) : undefined;
  const sender = extractSender(guardExpr, roles);
  const params = tr.params.slice(1).filter((p) => p.name !== "by");
  const quint = guardDef ? `${guardDef.quint}\n${tr.quint}` : tr.quint;
  return {
    id: `${tr.name}:${from}->${to}${extra?.idSuffix ?? ""}`,
    name: tr.name,
    from,
    to,
    ...(guardDef ? { guard: guardDef.name, guardExpr } : {}),
    ...(extra?.condition ? { condition: extra.condition } : {}),
    ...(sender ? { sender } : {}),
    params,
    story: tr.story,
    ruleKey: tr.ruleKey,
    ruleHeading: tr.ruleHeading,
    quint,
    ...(extra?.liveness ? { liveness: extra.liveness } : {}),
    ...(from === to ? { selfLoop: true } : {}),
  };
}

function buildEnumProjection(
  ctx: ProjectionContext,
  stateType: string,
  statusField: string,
  statusEnumType: string,
  variants: string[],
): ProjectionOutput {
  const { parsed, initialObj, transitions, guards, roles } = ctx;
  const initialStatus = typeof initialObj?.[statusField] === "string" && variants.includes(initialObj[statusField])
    ? initialObj[statusField] : variants[0];
  const nodeMap = new Map<string, GraphNode>(variants.map((v) => [v, { id: v, label: v, ...(v === initialStatus ? { initial: true } : {}), invariants: [] }]));
  const globalInvariants: SpecModelGraph["globalInvariants"] = [];
  for (const def of parsed.defs) {
    if (!/^always[A-Z]/.test(def.name)) continue;
    const expr = collapse(def.body);
    const scoped = extractScopedStates(expr, statusField, variants);
    if (scoped.length) {
      for (const st of scoped) nodeMap.get(st)?.invariants.push(def.ruleHeading);
    } else {
      globalInvariants.push({ name: def.name, heading: def.ruleHeading, expr, ruleKey: def.ruleKey });
    }
  }
  const escapedStatus = escapeRegex(statusField);
  const goals = collectGoals(parsed.defs, nodeMap, (expr) => {
    const pureMatch = expr.match(new RegExp(`^\\w+\\.${escapedStatus}\\s*==\\s*([A-Z][A-Za-z0-9_]*)$`));
    if (pureMatch) return { id: pureMatch[1], exact: true };
    const anyMatch = expr.match(new RegExp(`\\b\\w+\\.${escapedStatus}\\s*==\\s*([A-Z][A-Za-z0-9_]*)\\b`));
    return anyMatch ? { id: anyMatch[1], exact: false } : undefined;
  });

  const livenessByFrom = new Map<string, { rule: string; within?: number }>();
  for (const def of parsed.defs) {
    if (!/^leadsTo[A-Z]/.test(def.name)) continue;
    for (const st of extractScopedStates(collapse(def.body), statusField, variants)) {
      livenessByFrom.set(st, { rule: def.name, within: parsed.withins.get(def.name) });
    }
  }

  const fromCountByState = new Map<string, number>();
  for (const u of transitions) {
    const uFrom = extractFromStates(guards.get(u.name)?.body, u.params[0]?.name ?? "s", statusField, variants);
    if (!uFrom) continue;
    for (const st of new Set(uFrom)) {
      fromCountByState.set(st, (fromCountByState.get(st) ?? 0) + 1);
    }
  }

  const edges: GraphEdge[] = [];
  for (const tr of transitions) {
    const guardDef = guards.get(tr.name);
    const guardExpr = guardDef ? collapse(guardDef.body) : undefined;
    const stateParam = tr.params[0]?.name ?? "s";
    const enumParam = tr.params.slice(1).find((p) => p.type === statusEnumType && p.name !== "by")?.name;
    const branches = extractTargetBranches(tr.body, statusField, variants, enumParam);
    const fromStates = extractFromStates(guardExpr, stateParam, statusField, variants)
      ?? extractFromStates(collapse(tr.body), stateParam, statusField, variants);

    if (branches.some((b) => b.isParam) && enumParam) {
      const sp = escapeRegex(stateParam);
      const ep = escapeRegex(enumParam);
      const forbid = guardExpr?.match(new RegExp(`not\\s*\\(\\s*${sp}\\.${escapedStatus}\\s*==\\s*([A-Z]\\w*)\\s+and\\s+${ep}\\s*==\\s*([A-Z]\\w*)\\s*\\)`));
      const noSame = Boolean(guardExpr && new RegExp(`${sp}\\.${escapedStatus}\\s*!=\\s*${ep}`).test(guardExpr));
      for (const from of fromStates ?? variants) {
        for (const to of variants) {
          if (noSame && from === to) continue;
          if (forbid && forbid[1] === from && forbid[2] === to) continue;
          edges.push(makeEdge(tr, guardDef, roles, from, to));
        }
      }
      continue;
    }

    const sources = fromStates ?? [initialStatus];
    for (const from of sources) {
      for (let bi = 0; bi < branches.length; bi++) {
        const branch = branches[bi];
        const to = branch.to === "__SELF__" ? from : branch.to;
        const fair = parsed.fairs.get(tr.name);
        const live = livenessByFrom.get(from);
        const liveness = live && from !== to && (fair || fromCountByState.get(from) === 1)
          ? { rule: live.rule, ...(live.within !== undefined ? { within: live.within } : {}), ...(fair ? { fair } : {}) }
          : undefined;
        edges.push(makeEdge(tr, guardDef, roles, from, to, {
          idSuffix: branches.length > 1 ? `#${bi}` : "",
          condition: branch.condition,
          liveness,
        }));
      }
    }
  }
  return {
    nodes: [...nodeMap.values()], edges, globalInvariants, goals,
    projectionLabel: `State enum: ${stateType}.${statusField} (${statusEnumType})`,
  };
}

interface ProjectedSpec {
  boolField: string;
  listField: string;
  ids: { tt: string; tf: string; ft: string; ff: string };
}

function projectedMeta(boolField: string, listField: string): { meta: ProjectedSpec; labels: Record<string, string> } {
  const isOnline = boolField === "online";
  const isQueue = ["pending", "queue", "queued"].includes(listField);
  const bTrue = isOnline ? "Online" : cap(boolField);
  const bFalse = isOnline ? "Offline" : `Not ${boolField}`;
  const lEmpty = isQueue ? "Synced" : `Empty ${listField}`;
  const lSome = isQueue ? "Queued" : `Has ${listField}`;
  const ids = isOnline && isQueue
    ? { tf: "online_synced", tt: "online_queued", ff: "offline_synced", ft: "offline_queued" }
    : { tf: `${boolField}_empty`, tt: `${boolField}_nonempty`, ff: `not_${boolField}_empty`, ft: `not_${boolField}_nonempty` };
  return {
    meta: { boolField, listField, ids },
    labels: {
      [ids.tf]: `${bTrue} · ${lEmpty}`,
      [ids.tt]: `${bTrue} · ${lSome}`,
      [ids.ff]: `${bFalse} · ${lEmpty}`,
      [ids.ft]: `${bFalse} · ${lSome}`,
    },
  };
}

function buildProjectedProjection(
  ctx: ProjectionContext,
  boolField: string,
  listField: string,
): ProjectionOutput {
  const { parsed, initialObj, transitions, guards, roles } = ctx;
  const { meta, labels } = projectedMeta(boolField, listField);
  const initBool = typeof initialObj?.[boolField] === "boolean" ? initialObj[boolField] : true;
  const initList = Array.isArray(initialObj?.[listField]) ? initialObj[listField].length > 0 : false;
  const initId = initBool ? (initList ? meta.ids.tt : meta.ids.tf) : (initList ? meta.ids.ft : meta.ids.ff);
  const predicates: Record<string, string> = {
    [meta.ids.tf]: `${boolField} && ${listField}.length == 0`,
    [meta.ids.tt]: `${boolField} && ${listField}.length > 0`,
    [meta.ids.ff]: `!${boolField} && ${listField}.length == 0`,
    [meta.ids.ft]: `!${boolField} && ${listField}.length > 0`,
  };
  const nodes: GraphNode[] = [meta.ids.tf, meta.ids.tt, meta.ids.ff, meta.ids.ft].map((id) => ({
    id, label: labels[id], ...(id === initId ? { initial: true } : {}), invariants: [], predicate: predicates[id],
  }));
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const globalInvariants: SpecModelGraph["globalInvariants"] = parsed.defs
    .filter((d) => /^always[A-Z]/.test(d.name))
    .map((d) => ({ name: d.name, heading: d.ruleHeading, expr: collapse(d.body), ruleKey: d.ruleKey }));
  const escBool = escapeRegex(boolField);
  const escList = escapeRegex(listField);
  const goals = collectGoals(parsed.defs, nodeMap, (expr) => {
    const negBool = new RegExp(`not\\s*\\(\\s*\\w+\\.${escBool}\\s*\\)`).test(expr);
    const hasItems = new RegExp(`\\w+\\.${escList}\\.length\\(\\)\\s*(?:>|>=)\\s*[1-9]`).test(expr);
    const noItems = new RegExp(`\\w+\\.${escList}\\.length\\(\\)\\s*==\\s*0`).test(expr);
    const id = negBool ? (hasItems ? meta.ids.ft : meta.ids.ff) : noItems ? meta.ids.tf : hasItems ? meta.ids.tt : undefined;
    return id ? { id, exact: false } : undefined;
  });

  const edges: GraphEdge[] = [];
  const idFor = (b: boolean, nonEmpty: boolean) => (b ? (nonEmpty ? meta.ids.tt : meta.ids.tf) : (nonEmpty ? meta.ids.ft : meta.ids.ff));
  for (const tr of transitions) {
    const guardDef = guards.get(tr.name);
    const guardExpr = guardDef ? collapse(guardDef.body) : undefined;
    const stateParam = tr.params[0]?.name ?? "c";
    const sp = escapeRegex(stateParam);

    const reqFalse = Boolean(guardExpr && new RegExp(`(?:not\\s*\\(\\s*${sp}\\.${escBool}\\s*\\)|${sp}\\.${escBool}\\s*==\\s*false)`).test(guardExpr));
    const reqTrue = !reqFalse && Boolean(guardExpr && new RegExp(`\\b${sp}\\.${escBool}\\b`).test(guardExpr));
    const boolInputs = reqTrue ? [true] : reqFalse ? [false] : [true, false];

    const boolAssign = extractFieldExpr(tr.body, boolField);
    const nextBool = (b: boolean) => (boolAssign === "true" ? true : boolAssign === "false" ? false : b);

    const listAssign = extractFieldExpr(tr.body, listField) ?? "";
    const addsList = /\.(?:append|concat)\s*\(/.test(listAssign);
    const removesList = /\b(?:without|drop|tail|take)\s*\(|\.select\s*\(|^List\(\s*\)$/.test(listAssign);

    const pairs: [string, string][] = [];
    for (const b of boolInputs) {
      const nb = nextBool(b);
      if (addsList) {
        pairs.push([idFor(b, false), idFor(nb, true)]);
        if (!b) pairs.push([idFor(b, true), idFor(nb, true)]);
      } else if (removesList) {
        pairs.push([idFor(b, true), idFor(nb, false)]);
      } else if (nb !== b) {
        pairs.push([idFor(b, false), idFor(nb, false)], [idFor(b, true), idFor(nb, true)]);
      } else {
        pairs.push([idFor(b, false), idFor(nb, false)]);
      }
    }
    for (const [from, to] of pairs) edges.push(makeEdge(tr, guardDef, roles, from, to));
  }
  return {
    nodes, edges, globalInvariants, goals,
    projectionLabel: `Projected: ${boolField} × ${listField}.length > 0`,
  };
}

function chooseProjection(
  parsed: ParsedSpecData,
  stateType: string | undefined,
  stateFields: { name: string; type: string }[],
  guards: Map<string, ParsedDef>,
): { kind: "enum"; statusField: string; enumType: string; variants: string[] }
  | { kind: "projected"; boolField: string; listField: string }
  | { kind: "topology" }
  | { kind: "library" } {
  const hasInitial = parsed.vals.some((v) => v.name === "initial");
  if (!hasInitial) return { kind: "library" };
  const enumFields = stateFields.filter((f) => parsed.enums.has(f.type));
  const guardBodies = [...guards.values()].map((g) => g.body);
  const pickedEnum = enumFields.find((f) => LIFECYCLE_FIELDS.has(f.name))
    ?? enumFields.find((f) => guardBodies.some((b) => new RegExp(`\\.${escapeRegex(f.name)}\\b`).test(b)));
  if (pickedEnum) {
    return { kind: "enum", statusField: pickedEnum.name, enumType: pickedEnum.type, variants: parsed.enums.get(pickedEnum.type)! };
  }
  const boolFields = stateFields.filter((f) => f.type === "bool");
  const listFields = stateFields.filter((f) => /^(?:List|Set)\[/.test(f.type));
  if (boolFields.length && listFields.length) {
    const boolField = PRIMARY_BOOL_FIELDS.find((n) => boolFields.some((f) => f.name === n)) ?? boolFields[0].name;
    const listField = PRIMARY_LIST_FIELDS.find((n) => listFields.some((f) => f.name === n)) ?? listFields[0].name;
    return { kind: "projected", boolField, listField };
  }
  return stateType || hasInitial ? { kind: "topology" } : { kind: "library" };
}

function roleOfRule(block: ParsedRuleBlock, transitions: Set<string>, guards: Set<string>): RuleRole {
  if (block.defs.some((d) => transitions.has(d) || guards.has(d))) return "transition";
  if (block.defs.some((d) => /^always[A-Z]/.test(d))) return "always";
  if (block.defs.some((d) => /^step[A-Z]/.test(d))) return "step";
  if (block.defs.some((d) => /^sometimes[A-Z]/.test(d))) return "sometimes";
  if (block.defs.some((d) => /^leadsTo[A-Z]/.test(d))) return "leadsTo";
  if (block.defs.some((d) => /^law[A-Z]/.test(d))) return "law";
  if (block.defs.some((d) => /^refines[A-Z]/.test(d))) return "refines";
  if (block.story === "Domain" || block.defs.includes("initial") || /^type\s+/m.test(block.quint)) return "domain";
  return "helper";
}

function enrichMeta(
  file: string,
  outline: ReturnType<typeof outlineOf>,
  parsed: ParsedSpecData,
  edges: GraphEdge[],
  transitions: ParsedDef[],
  guards: Map<string, ParsedDef>,
  components?: ComponentIndex,
  journeys?: Citation[],
): { stories: Record<string, StoryMeta>; rules: Record<string, RuleMeta>; specComponents: { id: string; name: string; file: string }[] } {
  const targetFile = normSpec(file);
  const allComponents = components?.components ?? [];
  const specCompsMap = new Map<string, { id: string; name: string; file: string }>();
  const compsByCitedHeading = new Map<string, { id: string; name: string; file: string }[]>();
  const sameSpecComps: { id: string; name: string; file: string; citedHeadings: Set<string>; uses: string[] }[] = [];

  for (const c of allComponents) {
    const citedHeadings = new Set<string>();
    for (const cit of c.citations ?? []) {
      if (normSpec(cit.spec) === targetFile) {
        citedHeadings.add(cit.heading);
        let list = compsByCitedHeading.get(cit.heading);
        if (!list) compsByCitedHeading.set(cit.heading, list = []);
        list.push({ id: c.id, name: c.name, file: c.source.file });
      }
    }
    const modelMatches = Boolean(c.model && normSpec(c.model.spec) === targetFile);
    if (modelMatches || citedHeadings.size > 0) {
      specCompsMap.set(c.id, { id: c.id, name: c.name, file: c.source.file });
      sameSpecComps.push({ id: c.id, name: c.name, file: c.source.file, citedHeadings, uses: c.uses ?? [] });
    }
  }

  const transSet = new Set(transitions.map((t) => t.name));
  const guardNameSet = new Set([...guards.values()].map((g) => g.name));
  const testFilesByHeading = new Map<string, Set<string>>();
  for (const c of journeys ?? []) {
    if (normSpec(c.spec) !== targetFile) continue;
    let set = testFilesByHeading.get(c.heading);
    if (!set) testFilesByHeading.set(c.heading, set = new Set());
    set.add(c.at.replace(/:\d+$/, ""));
  }
  const testFilesFor = (heading: string) => [...(testFilesByHeading.get(heading) ?? [])];

  const firstEdgeByRuleKey = new Map<string, GraphEdge>();
  const edgesByStory = new Map<string, GraphEdge[]>();
  for (const e of edges) {
    if (e.ruleKey && !firstEdgeByRuleKey.has(e.ruleKey)) firstEdgeByRuleKey.set(e.ruleKey, e);
    if (e.story) {
      let list = edgesByStory.get(e.story);
      if (!list) edgesByStory.set(e.story, list = []);
      list.push(e);
    }
  }

  const headingCounts = new Map<string, number>();
  for (const { heading } of parsed.ruleBlocks) headingCounts.set(heading, (headingCounts.get(heading) ?? 0) + 1);
  const blocksByStoryKey = new Map<string, ParsedRuleBlock[]>();
  const rules: Record<string, RuleMeta> = {};
  for (const block of parsed.ruleBlocks) {
    let sb = blocksByStoryKey.get(block.storyKey);
    if (!sb) blocksByStoryKey.set(block.storyKey, sb = []);
    sb.push(block);

    const role = roleOfRule(block, transSet, guardNameSet);
    const firstEdge = firstEdgeByRuleKey.get(block.key);
    const defsSet = new Set(block.defs);
    const linkedComps: RuleMeta["components"] = [];
    for (const c of sameSpecComps) {
      const citesRule = c.citedHeadings.has(block.heading);
      const symbols = c.uses.length > 0 ? c.uses.filter((sym) => defsSet.has(sym)) : [];
      if (citesRule || symbols.length > 0) {
        linkedComps.push({ id: c.id, name: c.name, file: c.file, symbols });
      }
    }
    const firstLine = block.quint.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("//"));
    rules[block.key] = {
      key: block.key,
      story: block.story,
      heading: block.heading,
      role,
      defs: block.defs,
      ...(firstEdge ? { transition: { name: firstEdge.name, from: firstEdge.from, to: firstEdge.to, sender: firstEdge.sender, guard: firstEdge.guard } } : {}),
      ...(firstLine ? { exprPreview: Array.from(firstLine).slice(0, 120).join("") } : {}),
      components: linkedComps,
      tests: [...new Set([...testFilesFor(block.key), ...(headingCounts.get(block.heading) === 1 ? testFilesFor(block.heading) : [])])],
    };
  }

  const stories: Record<string, StoryMeta> = {};
  for (const story of outline.stories) {
    const title = story.title.trim();
    const sKey = storyKey(title);
    const storyBlocks = blocksByStoryKey.get(sKey) ?? [];
    const storyEdges = edgesByStory.get(title) ?? [];
    const states = [...new Set(storyEdges.flatMap((e) => [e.from, e.to]))];
    const transNames = [...new Set(storyEdges.map((e) => e.name))];
    const allDefs = storyBlocks.flatMap((b) => b.defs);
    const compMap = new Map<string, { id: string; name: string; file: string }>();
    for (const b of storyBlocks) {
      for (const c of rules[b.key]?.components ?? []) compMap.set(c.id, { id: c.id, name: c.name, file: c.file });
    }
    for (const c of compsByCitedHeading.get(title) ?? []) {
      compMap.set(c.id, c);
    }
    const tests = [...new Set([...testFilesFor(title), ...storyBlocks.flatMap((b) => rules[b.key]?.tests ?? [])])];
    stories[sKey] = {
      key: sKey,
      title,
      states,
      transitions: transNames,
      counts: {
        transitions: allDefs.filter((d) => transSet.has(d)).length,
        invariants: allDefs.filter((d) => /^always[A-Z]/.test(d)).length,
        goals: allDefs.filter((d) => /^sometimes[A-Z]/.test(d)).length,
        steps: allDefs.filter((d) => /^step[A-Z]/.test(d)).length,
        liveness: allDefs.filter((d) => /^leadsTo[A-Z]/.test(d)).length,
      },
      components: [...compMap.values()],
      tests,
    };
  }
  return { stories, rules, specComponents: [...specCompsMap.values()] };
}

/** Statically parse a spec's Markdown and Quint blocks into a SpecModelGraph without throwing on drafts. */
export function graphOfSpec(
  file: string,
  specDir: string,
  text: string,
  components?: ComponentIndex,
  journeys?: Citation[],
): SpecModelGraph {
  const module = safeModuleName(file, specDir);
  const { outline, parsed } = parseSpecMarkdown(file, text);
  const initialVal = parsed.vals.find((v) => v.name === "initial");
  const initialParsed = initialVal ? parseQuintValue(initialVal.body) : undefined;
  const initialObj = initialParsed && typeof initialParsed === "object" && !Array.isArray(initialParsed)
    ? (initialParsed as Record<string, unknown>) : undefined;

  let stateType = initialVal?.type;
  if (!stateType && initialObj) {
    const initKeys = Object.keys(initialObj).sort().join(",");
    for (const [name, fields] of parsed.records) {
      if (fields.map((f) => f.name).sort().join(",") === initKeys) { stateType = name; break; }
    }
  }
  const stateFields = (stateType && parsed.records.get(stateType)) || [];
  const outputTypes = new Set<string>();
  if (stateType) {
    for (const [name, fields] of parsed.records) {
      if (fields.length === 2 && fields.some((f) => f.name === "state" && f.type === stateType) && fields.some((f) => f.name === "out")) {
        outputTypes.add(name);
      }
    }
  }

  const rulePrefix = /^(?:always|sometimes|step|leadsTo|law|refines|can)[A-Z]/;
  const transitions = !initialVal ? [] : parsed.defs.filter((d) => {
    if (rulePrefix.test(d.name) || d.params.length === 0) return false;
    const firstType = d.params[0].type;
    const ret = d.returnType;
    if (stateType) return firstType === stateType && (ret === stateType || (ret !== undefined && outputTypes.has(ret)));
    return d.body.includes(`...${d.params[0].name}`);
  });
  const guards = new Map<string, ParsedDef>();
  for (const tr of transitions) {
    const g = parsed.defs.find((d) => d.name === `can${cap(tr.name)}`);
    if (g) guards.set(tr.name, g);
  }
  const senderParam = transitions.flatMap((t) => t.params.filter((p) => p.name === "by"))[0];
  const roles = (senderParam && parsed.enums.get(senderParam.type)) ?? [];
  const roleType = roles.length > 0 ? senderParam?.type : undefined;

  const stepRules: SpecModelGraph["stepRules"] = parsed.defs
    .filter((d) => /^step[A-Z]/.test(d.name))
    .map((d) => ({ name: d.name, heading: d.ruleHeading, ruleKey: d.ruleKey }));

  const proj = chooseProjection(parsed, stateType, stateFields, guards);
  const ctx: ProjectionContext = { parsed, initialObj, transitions, guards, roles };
  let nodes: GraphNode[] = [];
  let edges: GraphEdge[] = [];
  let globalInvariants: SpecModelGraph["globalInvariants"];
  let goals: SpecModelGraph["goals"];
  let projectionLabel = "Library (no state machine)";
  let statusField: string | undefined;

  if (proj.kind === "enum") {
    statusField = proj.statusField;
    ({ nodes, edges, globalInvariants, goals, projectionLabel } = buildEnumProjection(
      ctx, stateType ?? "State", proj.statusField, proj.enumType, proj.variants,
    ));
  } else if (proj.kind === "projected") {
    ({ nodes, edges, globalInvariants, goals, projectionLabel } = buildProjectedProjection(
      ctx, proj.boolField, proj.listField,
    ));
  } else if (proj.kind === "topology") {
    const hubId = stateType ?? "State";
    projectionLabel = `Action topology: ${hubId}`;
    globalInvariants = parsed.defs.filter((d) => /^always[A-Z]/.test(d.name))
      .map((d) => ({ name: d.name, heading: d.ruleHeading, expr: collapse(d.body), ruleKey: d.ruleKey }));
    goals = collectGoals(parsed.defs);
    nodes = [{ id: hubId, label: hubId, initial: true, invariants: globalInvariants.map((i) => i.heading), predicate: stateFields.map((f) => f.name).join(", ") }];
    edges = transitions.map((tr) => makeEdge(tr, guards.get(tr.name), roles, hubId, hubId));
  } else {
    globalInvariants = parsed.defs.filter((d) => /^always[A-Z]/.test(d.name))
      .map((d) => ({ name: d.name, heading: d.ruleHeading, expr: collapse(d.body), ruleKey: d.ruleKey }));
    goals = collectGoals(parsed.defs);
  }

  const { stories, rules, specComponents } = enrichMeta(file, outline, parsed, edges, transitions, guards, components, journeys);
  return {
    file, module, ...(stateType ? { stateType } : {}), stateFields, roles, ...(roleType ? { roleType } : {}),
    projectionKind: proj.kind, projectionLabel, ...(statusField ? { statusField } : {}),
    ...(initialObj ? { initial: initialObj } : {}),
    nodes, edges, globalInvariants, stepRules, goals, stories, rules, components: specComponents, imports: parsed.imports,
  };
}

function safeContainedFile(realRoot: string, baseDir: string, candidate: string): string | undefined {
  if (!fs.existsSync(baseDir) || !fs.existsSync(candidate)) return undefined;
  let realBase: string;
  let realCandidate: string;
  try {
    realBase = fs.realpathSync(baseDir);
    realCandidate = fs.realpathSync(candidate);
  } catch {
    return undefined;
  }
  if (realBase !== realRoot && !realBase.startsWith(`${realRoot}${path.sep}`)) return undefined;
  if (realCandidate !== realBase && !realCandidate.startsWith(`${realBase}${path.sep}`)) return undefined;
  return fs.statSync(realCandidate, { throwIfNoEntry: false })?.isFile() ? realCandidate : undefined;
}

export function locateGenModule(root: string, moduleName: string): string | undefined {
  if (!/^[A-Za-z0-9_]+$/.test(moduleName)) return undefined;
  let realRoot: string;
  try { realRoot = fs.realpathSync(root); } catch { return undefined; }

  let cacheDir = ".spec-cache";
  try { cacheDir = loadConfig(root).cacheDir; } catch { /* fall back to default cacheDir */ }
  const oracleDir = path.join(root, cacheDir, "oracle");
  const fromOracle = safeContainedFile(realRoot, oracleDir, path.join(oracleDir, `${moduleName}.ts`));
  if (fromOracle) return fromOracle;

  const directDir = path.join(root, "gen");
  const direct = safeContainedFile(realRoot, directDir, path.join(directDir, `${moduleName}.ts`));
  if (direct) return direct;

  let dirs: string[];
  try { dirs = codeDirs(root); } catch { dirs = []; }
  for (const dir of dirs) {
    if (!dir) continue;
    const ownerGenDir = path.join(root, dir, "gen");
    const found = safeContainedFile(realRoot, ownerGenDir, path.join(ownerGenDir, `${moduleName}.ts`));
    if (found) return found;
  }
  return undefined;
}

const SIM_GRAPH_CACHE_LIMIT = 64;
const SIM_WORKER_RECYCLE_LIMIT = 48;

const SIM_WORKER_CODE = `
import { parentPort } from "node:worker_threads";

const modules = new Map();

function serializeWire(value) {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(serializeWire);
  if (value !== null && typeof value === "object") {
    const out = Object.create(null);
    for (const key of Object.keys(value)) {
      out[key] = serializeWire(value[key]);
    }
    return out;
  }
  return value;
}

function sampleParamValue(param, state, transName) {
  const rec = state && typeof state === "object" && !Array.isArray(state) ? state : {};
  if (param.type === "int") {
    if (param.name === "amount") {
      const due = typeof rec.due === "number" ? rec.due : 0;
      const paid = typeof rec.paid === "number" ? rec.paid : 0;
      if (transName === "takeBack") return paid > 0 ? paid : 1;
      return due - paid > 0 ? due - paid : 5;
    }
    if (param.name === "seq") {
      const pending = Array.isArray(rec.pending) ? rec.pending : [];
      return pending[0]?.seq ?? 1;
    }
    if (param.name === "version") return typeof rec.seen === "number" ? rec.seen + 1 : 1;
    return 1;
  }
  if (param.type === "bool") return true;
  if (param.type === "str") return "Ada";
  if (/^(?:List|Set)\\[/.test(param.type)) return [];
  if (param.type === "Op") {
    const made = typeof rec.made === "number" ? rec.made : 0;
    return { tag: "Create", id: "sim-" + (made + 1), title: "Sample item" };
  }
  return "";
}

parentPort.on("message", async (req) => {
  try {
    let mod = modules.get(req.url);
    if (!mod) {
      mod = await import(req.url);
      modules.set(req.url, mod);
    }
    if (mod.initial === undefined || typeof mod.step !== "function" || typeof mod.enabled !== "function") {
      parentPort.postMessage({ id: req.id, result: { available: false, module: req.moduleName, error: "module has no state machine" } });
      return;
    }
    const hasSender = typeof mod.parseSender === "function";
    const parsedReqState = req.hasState && typeof mod.parseState === "function" ? mod.parseState(req.state) : undefined;
    let state = req.hasState ? (parsedReqState !== undefined ? parsedReqState : req.state) : mod.initial;
    if (req.hasEvent) {
      const parsedReqEvent = typeof mod.parseEvent === "function" ? mod.parseEvent(req.event) : undefined;
      const event = parsedReqEvent !== undefined ? parsedReqEvent : req.event;
      const by = req.by ?? (hasSender ? req.roles[0] : undefined);
      const next = hasSender ? mod.step(state, event, by) : mod.step(state, event);
      state = next && typeof next === "object" && !Array.isArray(next) && "state" in next && "out" in next ? next.state : next;
    }
    const inv = typeof mod.inv === "function" ? Boolean(mod.inv(state)) : undefined;
    const enabledEvents = [];
    for (const edge of req.edges) {
      const sampleEvent = { type: edge.name };
      for (const p of edge.params) sampleEvent[p.name] = sampleParamValue(p, state, edge.name);
      const senderCandidates = hasSender
        ? [...new Set([req.by, edge.sender, ...req.roles].filter((v) => typeof v === "string"))]
        : [undefined];
      let allowed = false;
      let chosenSender = edge.sender ?? (typeof req.by === "string" ? req.by : undefined);
      for (const candidate of senderCandidates) {
        try {
          if (hasSender ? mod.enabled(state, sampleEvent, candidate) : mod.enabled(state, sampleEvent)) {
            allowed = true;
            chosenSender = candidate;
            break;
          }
        } catch {}
      }
      if (!allowed && req.projectionKind === "enum" && edge.params.length === 1) {
        for (const nodeId of req.nodeIds) {
          const alt = { ...sampleEvent, [edge.params[0].name]: nodeId };
          for (const candidate of senderCandidates) {
            try {
              if (hasSender ? mod.enabled(state, alt, candidate) : mod.enabled(state, alt)) {
                allowed = true;
                chosenSender = candidate;
                sampleEvent[edge.params[0].name] = nodeId;
                break;
              }
            } catch {}
          }
          if (allowed) break;
        }
      }
      enabledEvents.push({ name: edge.name, allowed, ...(chosenSender ? { sender: chosenSender } : {}), sampleEvent: serializeWire(sampleEvent) });
    }
    parentPort.postMessage({
      id: req.id,
      result: {
        available: true,
        module: req.moduleName,
        state: serializeWire(state),
        initial: serializeWire(mod.initial),
        inv,
        enabledEvents,
      },
    });
  } catch (e) {
    parentPort.postMessage({
      id: req.id,
      result: { available: false, module: req.moduleName, error: e instanceof Error ? e.message : String(e) },
    });
  }
});
`;

interface SimWorkerHandle {
  worker: Worker;
  loadedUrls: Set<string>;
  loadedDeps: Map<string, string>;
  pending: Map<number, (result: SimResult) => void>;
  retiring: boolean;
}

const SIM_TIMEOUT_MS = 5000;

function failPending(handle: SimWorkerHandle, error: string): void {
  for (const finish of handle.pending.values()) finish({ available: false, module: "", error });
}

function computeGenModuleHash(genFile: string): { hash: string; deps: Map<string, string> } {
  const deps = new Map<string, string>();
  const parts: string[] = [];
  const walk = (file: string) => {
    const abs = path.resolve(file);
    if (deps.has(abs)) return;
    const text = fs.readFileSync(abs, "utf8");
    deps.set(abs, short(text));
    parts.push(`${abs}\0${text}`);
    for (const match of text.matchAll(/(?:^|\n)\s*(?:import|export)\s+[\s\S]*?\bfrom\s+["'](\.[^"']+)["']/g)) {
      const target = path.resolve(path.dirname(abs), match[1]);
      if (fs.existsSync(target)) walk(target);
    }
  };
  walk(genFile);
  return { hash: short(parts.join("\0")), deps };
}

function workerHasStaleDep(handle: SimWorkerHandle, deps: ReadonlyMap<string, string>): boolean {
  for (const [file, fileHash] of deps) {
    const prev = handle.loadedDeps.get(file);
    if (prev !== undefined && prev !== fileHash) return true;
  }
  return false;
}

function resolveActiveNode(graph: SpecModelGraph | undefined, state: unknown): string | undefined {
  if (!graph || !state || typeof state !== "object" || Array.isArray(state)) return undefined;
  const rec = state as Record<string, unknown>;
  if (graph.projectionKind === "enum" && graph.statusField) {
    const v = rec[graph.statusField];
    return typeof v === "string" ? v : undefined;
  }
  if (graph.projectionKind === "projected") {
    const boolField = PRIMARY_BOOL_FIELDS.find((n) => typeof rec[n] === "boolean")
      ?? graph.stateFields.find((f) => f.type === "bool")?.name;
    const listField = PRIMARY_LIST_FIELDS.find((n) => Array.isArray(rec[n]))
      ?? graph.stateFields.find((f) => /^(?:List|Set)\[/.test(f.type))?.name;
    if (boolField && listField) {
      const { meta } = projectedMeta(boolField, listField);
      const b = Boolean(rec[boolField]);
      const nonEmpty = Array.isArray(rec[listField]) && (rec[listField] as unknown[]).length > 0;
      return b ? (nonEmpty ? meta.ids.tt : meta.ids.tf) : (nonEmpty ? meta.ids.ft : meta.ids.ff);
    }
  }
  if (graph.projectionKind === "topology") return graph.nodes[0]?.id;
  return undefined;
}

export class Simulator {
  private readonly workers = new Set<SimWorkerHandle>();
  private readonly graphCache = new Map<string, { hash: string; graph: SpecModelGraph }>();
  private activeWorker: SimWorkerHandle | undefined;
  private requestId = 0;
  private closing: Promise<void> | undefined;

  close(): Promise<void> {
    return this.closing ??= Promise.all(Array.from(this.workers, (handle) => {
      failPending(handle, "simulation worker closed");
      return handle.worker.terminate().catch(() => undefined);
    })).then(() => {
      this.activeWorker = undefined;
      this.graphCache.clear();
    });
  }

  private cachedSpecGraphForModule(root: string, specDir: string, moduleName: string): SpecModelGraph | undefined {
    const rel = `${specDir}/${moduleName.replaceAll("__", "/")}`;
    for (const candidate of [`${rel}.md`, `${rel}/index.md`]) {
      const full = path.join(root, candidate);
      if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) continue;
      const text = fs.readFileSync(full, "utf8");
      const key = `${specDir}\0${full}`;
      const hash = short(text);
      const hit = this.graphCache.get(key);
      if (hit && hit.hash === hash) return hit.graph;
      const graph = graphOfSpec(candidate, specDir, text);
      if (this.graphCache.size >= SIM_GRAPH_CACHE_LIMIT) {
        const oldest = this.graphCache.keys().next().value;
        if (oldest !== undefined) this.graphCache.delete(oldest);
      }
      this.graphCache.set(key, { hash, graph });
      return graph;
    }
    return undefined;
  }

  private getWorker(moduleUrl: string, deps: ReadonlyMap<string, string>): SimWorkerHandle {
    if (this.activeWorker) {
      const staleDep = workerHasStaleDep(this.activeWorker, deps);
      const overLimit = !this.activeWorker.loadedUrls.has(moduleUrl) && this.activeWorker.loadedUrls.size >= SIM_WORKER_RECYCLE_LIMIT;
      if (staleDep || (overLimit && this.activeWorker.pending.size === 0)) {
        const old = this.activeWorker;
        this.activeWorker = undefined;
        if (old.pending.size === 0) {
          void old.worker.terminate().catch(() => undefined);
        } else {
          old.retiring = true;
        }
      }
    }
    if (this.activeWorker) return this.activeWorker;
    const worker = new Worker(SIM_WORKER_CODE, { eval: true });
    worker.unref();
    const handle: SimWorkerHandle = { worker, loadedUrls: new Set(), loadedDeps: new Map(), pending: new Map(), retiring: false };
    worker.on("message", (msg: { id: number; result: SimResult }) => {
      const resolve = handle.pending.get(msg.id);
      if (resolve) {
        handle.pending.delete(msg.id);
        resolve(msg.result);
      }
      if (handle.retiring && handle.pending.size === 0) {
        void handle.worker.terminate().catch(() => undefined);
      }
    });
    const failAll = (reason: string) => {
      if (this.activeWorker === handle) this.activeWorker = undefined;
      failPending(handle, reason);
    };
    worker.on("error", (err: unknown) => failAll(err instanceof Error ? err.message : String(err)));
    worker.on("exit", (code) => {
      this.workers.delete(handle);
      if (handle.pending.size > 0) failAll(`simulation worker exited (${code})`);
      if (this.activeWorker === handle) this.activeWorker = undefined;
    });
    this.activeWorker = handle;
    this.workers.add(handle);
    return handle;
  }

  async simulate(
    root: string,
    moduleName: string,
    body: { state?: unknown; event?: unknown; by?: unknown },
  ): Promise<SimResult> {
    if (this.closing) return { available: false, module: moduleName, error: "simulation worker closed" };
    const genFile = locateGenModule(root, moduleName);
    if (!genFile) return { available: false, module: moduleName };
    try {
      const { hash, deps } = computeGenModuleHash(genFile);
      const url = `${pathToFileURL(genFile).href}?h=${hash}`;
      const graph = this.cachedSpecGraphForModule(root, specDirOf(root), moduleName);
      const uniqueEdges = new Map<string, GraphEdge>();
      for (const edge of graph?.edges ?? []) if (!uniqueEdges.has(edge.name)) uniqueEdges.set(edge.name, edge);
      const handle = this.getWorker(url, deps);
      handle.loadedUrls.add(url);
      for (const [file, fileHash] of deps) handle.loadedDeps.set(file, fileHash);
      const id = ++this.requestId;
      const raw = await new Promise<SimResult>((resolve) => {
        let settled = false;
        const finish = (res: SimResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          handle.pending.delete(id);
          resolve(res);
        };
        const timer = setTimeout(() => {
          if (this.activeWorker === handle) this.activeWorker = undefined;
          void handle.worker.terminate().catch(() => undefined);
          finish({ available: false, module: moduleName, error: "simulation timed out" });
        }, SIM_TIMEOUT_MS);
        timer.unref?.();
        handle.pending.set(id, finish);
        try {
          handle.worker.postMessage({
            id,
            url,
            moduleName,
            hasState: body.state !== undefined,
            state: body.state,
            hasEvent: body.event !== undefined,
            event: body.event,
            by: body.by,
            roles: graph?.roles ?? [],
            projectionKind: graph?.projectionKind,
            nodeIds: (graph?.nodes ?? []).map((n) => n.id),
            edges: [...uniqueEdges.values()].map((e) => ({ name: e.name, params: e.params, sender: e.sender })),
          });
        } catch (postErr) {
          finish({ available: false, module: moduleName, error: postErr instanceof Error ? postErr.message : String(postErr) });
        }
      });
      if (!raw.available) return { ...raw, module: moduleName };
      return { ...raw, activeNode: resolveActiveNode(graph, raw.state) };
    } catch (e) {
      return { available: false, module: moduleName, error: (e as Error).message };
    }
  }
}
