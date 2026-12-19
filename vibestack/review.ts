import fs from "node:fs";
import path from "node:path";
import type * as TS from "typescript";
import { loadConfig } from "./config.ts";
import { lasting } from "./installed.ts";
import { readSpecs, isStd, bareQuint as bare, heading, type Import, type Spec, type Story, type Rule } from "./parse.ts";
import { sha, short, readSrc, indent, writeWhole, citationHeading, citations, citationTargets, tsApi, type Citation, type SrcFile } from "./util.ts";
import { DECLASSIFY } from "./gen/secrecy.ts";

/**
 * Obligations that hold in simulation but that Dafny cannot prove on its own,
 * accepted by a person: per unit, the list, and a fingerprint of the unit's
 * Quint, without its comments, and proof file when they were accepted. A list
 * accepted for another text no longer counts.
 */
export interface Accepted { text: string; unproved: string[] }
export interface ReviewLock { version: 1; specs: Record<string, Lock>; contracts: Record<string, string>; unproved: Record<string, Accepted> }
export const ledgerFile = (root: string) => path.join(root, loadConfig(root).spec.dir, "lock.json");
const emptyLock = (): ReviewLock => ({ version: 1, specs: {}, contracts: {}, unproved: {} });
export type ReviewSpec = Pick<Spec, "file" | "name" | "preamble" | "rules" | "stories" | "uses"> & Partial<Pick<Spec, "kinds" | "instances">>;
/** Every spec a spec imports: those whose definitions its module takes, and the kinds its instances are of. */
const importsOf = (spec: ReviewSpec): Import[] => (spec.kinds?.length ? [...spec.uses, ...spec.kinds] : spec.uses);

/** One versioned ledger owns review and proof acceptance for the entire spec tree. A check reads it once and passes it on. */
export function readReviewLock(root: string): ReviewLock {
  const specDir = loadConfig(root).spec.dir;
  const file = path.join(root, specDir, "lock.json");
  if (!fs.existsSync(file)) return emptyLock();
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
  const specPrefix = `${specDir}/`;
  const validSpecKey = (key: string) => key.startsWith(specPrefix) && key.endsWith(".md") && key.length > specPrefix.length + 3;
  if (!object(data) || data.version !== 1 || !object(data.specs) || !object(data.contracts) || !object(data.unproved)
    || Object.entries(data.specs).some(([specFile, rules]) => !validSpecKey(specFile) || !object(rules) || Object.values(rules).some((v) => !strings(v)))
    || Object.values(data.contracts).some((v) => typeof v !== "string")
    || Object.values(data.unproved).some((v) => !object(v) || typeof v.text !== "string" || !strings(v.unproved)))
    throw new Error(`${specDir}/lock.json has an unsupported version or invalid review records`);
  return data as unknown as ReviewLock;
}

const lockText = (lock: ReviewLock) => JSON.stringify(lock, null, 2) + "\n";
/** Whether writing this ledger would change the file on disk, which `check --frozen` refuses. */
export function changesLedger(root: string, lock: ReviewLock): boolean {
  const file = ledgerFile(root);
  return !fs.existsSync(file) || fs.readFileSync(file, "utf8") !== lockText(lock);
}
/** Publish all sections together; an interrupted write cannot leave half a ledger, and an unchanged one is left as it is. */
export function writeReviewLock(root: string, lock: ReviewLock) {
  if (changesLedger(root, lock)) writeWhole(ledgerFile(root), lockText(lock));
}
/** Prose may be re-wrapped without becoming a different sentence. Code may not: a line break can end a comment. */
const proseFingerprint = (prose: string) => short(prose.replace(/\s+/g, " ").trim());
const fingerprintCache = new WeakMap<Rule, readonly [string, string]>();
const fingerprint = (r: Rule): readonly [string, string] => {
  let cached = fingerprintCache.get(r);
  if (!cached) {
    cached = [proseFingerprint(r.prose), short(r.code.split("\n").map((l) => l.trimEnd()).join("\n").trim())];
    fingerprintCache.set(r, cached);
  }
  return cached;
};
/** A story is recorded under its heading, which no rule's key can be. */
const storyKey = (s: Story) => `## ${s.title}`;

/** The identifiers a piece of Quint mentions, outside comments and strings: `A::n` as a qualified pair, every other one bare. */
function mentions(code: string): { bare: Set<string>; qualified: [string, string][] } {
  const qualified: [string, string][] = [];
  const rest = bare(code).replace(/([A-Za-z_]\w*)\s*::\s*([A-Za-z_]\w*)/g, (_, q, n) => { qualified.push([q, n]); return " "; });
  return { bare: new Set(rest.match(/[A-Za-z_]\w*/g) ?? []), qualified };
}
const definesCache = new WeakMap<Rule, string[]>();
/** The names a rule's Quint defines: its definitions and types, and the variants of its sum types. */
export function defines(rule: Rule): string[] {
  let cached = definesCache.get(rule);
  if (cached) return cached;
  const variants: string[] = [];
  let typeBody: string[] | undefined;
  const flushType = () => {
    if (!typeBody) return;
    const joined = typeBody.join("\n");
    if (joined.includes("|") || joined.includes("(")) {
      for (const line of typeBody) {
        for (const m of line.matchAll(/(?:^|\|)\s*([A-Z]\w*)\s*(?=\(|\||$)/g)) variants.push(m[1]);
      }
    }
    typeBody = undefined;
  };
  for (const line of bare(rule.code).split("\n")) {
    const declared = line.match(/^\s*(?:pure\s+)?(?:def|val|type|import|var|const)\b/);
    if (declared) {
      flushType();
      if (/^\s*type\s+\w+\s*=/.test(line)) typeBody = [line.slice(line.indexOf("=") + 1)];
      continue;
    }
    if (typeBody) typeBody.push(line);
  }
  flushType();
  cached = [...rule.defs, ...variants];
  definesCache.set(rule, cached);
  return cached;
}
const definedIn = new WeakMap<ReviewSpec, Map<string, Rule[]>>();
function namesOf(spec: ReviewSpec): Map<string, Rule[]> {
  let names = definedIn.get(spec);
  if (!names) {
    names = new Map();
    for (const r of spec.rules) for (const n of defines(r)) names.set(n, [...(names.get(n) ?? []), r]);
    definedIn.set(spec, names);
  }
  return names;
}

/** A rule whose Quint another rule's Quint relies on, and the names it is relied on for. */
interface Dependency { spec: ReviewSpec; rule: Rule; names: Set<string> }

const mentionsCache = new WeakMap<Rule, { bare: Set<string>; qualified: [string, string][] }>();
function ruleMentions(rule: Rule): { bare: Set<string>; qualified: [string, string][] } {
  let found = mentionsCache.get(rule);
  if (!found) {
    found = mentions(rule.code);
    mentionsCache.set(rule, found);
  }
  return found;
}
const specsByNameCache = new WeakMap<readonly ReviewSpec[], Map<string, ReviewSpec>>();
function specsByName(specs: readonly ReviewSpec[]): Map<string, ReviewSpec> {
  let index = specsByNameCache.get(specs);
  if (!index) {
    index = new Map(specs.map((spec) => [spec.name, spec]));
    specsByNameCache.set(specs, index);
  }
  return index;
}

interface UseIndex {
  stars: Import[];
  byName: Map<string, Import[]>;
  byAlias: Map<string, Import[]>;
}
const usesIndexCache = new WeakMap<ReviewSpec, UseIndex>();
function usesOf(spec: ReviewSpec): UseIndex {
  let index = usesIndexCache.get(spec);
  if (!index) {
    const stars: Import[] = [];
    const byName = new Map<string, Import[]>();
    const byAlias = new Map<string, Import[]>();
    for (const u of importsOf(spec)) {
      if (u.star) stars.push(u);
      else {
        for (const n of u.names) {
          const list = byName.get(n);
          if (list) list.push(u);
          else byName.set(n, [u]);
        }
      }
      const alias = u.alias ?? u.module;
      const aliasList = byAlias.get(alias);
      if (aliasList) aliasList.push(u);
      else byAlias.set(alias, [u]);
    }
    index = { stars, byName, byAlias };
    usesIndexCache.set(spec, index);
  }
  return index;
}

interface DirectDep { key: string; spec: ReviewSpec; rule: Rule; names: string[] }
type RuleCache<T> = WeakMap<readonly ReviewSpec[], WeakMap<ReviewSpec, WeakMap<Rule, T>>>;
const directDepsCache: RuleCache<DirectDep[]> = new WeakMap();
const dependenciesCache: RuleCache<Dependency[]> = new WeakMap();

function ruleCacheFor<T>(root: RuleCache<T>, specs: readonly ReviewSpec[], spec: ReviewSpec): WeakMap<Rule, T> {
  let bySpec = root.get(specs);
  if (!bySpec) root.set(specs, bySpec = new WeakMap());
  let byRule = bySpec.get(spec);
  if (!byRule) bySpec.set(spec, byRule = new WeakMap());
  return byRule;
}

function directDependencies(spec: ReviewSpec, rule: Rule, specs: readonly ReviewSpec[], byName: Map<string, ReviewSpec>): DirectDep[] {
  const byRule = ruleCacheFor(directDepsCache, specs, spec);
  const cached = byRule.get(rule);
  if (cached) return cached;

  const homes = (from: readonly Import[], n: string) => {
    const out: (readonly [ReviewSpec, Rule])[] = [];
    for (const u of from) {
      const d = byName.get(u.module);
      const defs = d && namesOf(d).get(n);
      if (defs) for (const x of defs) out.push([d, x] as const);
    }
    return out;
  };
  const { bare: names, qualified } = ruleMentions(rule);
  const sNames = namesOf(spec);
  const sUses = usesOf(spec);
  const unqualified = (n: string) => {
    const own = sNames.get(n);
    if (own) return own.map((x) => [spec, x] as const);
    const named = sUses.byName.get(n);
    if (!sUses.stars.length) return named ? homes(named, n) : [];
    if (!named) return homes(sUses.stars, n);
    return [...homes(sUses.stars, n), ...homes(named, n)];
  };
  const edges = new Map<string, { spec: ReviewSpec; rule: Rule; names: Set<string> }>();
  const add = (n: string, at: readonly (readonly [ReviewSpec, Rule])[]) => {
    for (const [ds, dr] of at) {
      if (dr === rule) continue;
      const key = `${ds.file}\0${dr.key}`;
      const existing = edges.get(key);
      if (existing) existing.names.add(n);
      else edges.set(key, { spec: ds, rule: dr, names: new Set([n]) });
    }
  };
  for (const n of names) add(n, unqualified(n));
  for (const [q, n] of qualified) {
    const via = sUses.byAlias.get(q);
    add(`${q}::${n}`, via ? homes(via, n) : [...unqualified(n), ...homes(importsOf(spec), n)]);
  }
  // An instance must meet every rule of its kind, whichever it names: a change to any of them is a change to what it means.
  for (const instance of spec.instances ?? []) if (rule.defs.includes(instance.name)) for (const kind of spec.kinds ?? []) {
    const of = byName.get(kind.module);
    if (of && namesOf(of).has(instance.type.split("::").pop()!)) add(instance.type, of.rules.map((x) => [of, x] as const));
  }
  const result = [...edges].map(([key, e]): DirectDep => ({ key, spec: e.spec, rule: e.rule, names: [...e.names] }));
  byRule.set(rule, result);
  return result;
}

/**
 * The rules whose Quint `rule` relies on, directly or through others, in its own spec and in the specs it imports.
 * A bare name is looked up first in the spec that mentions it, then in the specs that one imports with `.*` or by that
 * name; `A::n` only in the spec imported as `A` (or, if no import is called `A`, as a bare name would be). The scan is
 * conservative: an identifier that happens to share a definition's name counts as a use of it.
 */
export function dependencies(spec: ReviewSpec, rule: Rule, specs: readonly ReviewSpec[]): Dependency[] {
  const byRule = ruleCacheFor(dependenciesCache, specs, spec);
  const cached = byRule.get(rule);
  if (cached) return cached;

  const byName = specsByName(specs);
  const found = new Map<string, Dependency>();
  const addFound = (key: string, ds: ReviewSpec, dr: Rule, names: Iterable<string>): boolean => {
    if (dr === rule) return false;
    const seen = found.get(key);
    if (seen) {
      for (const n of names) seen.names.add(n);
      return false;
    }
    found.set(key, { spec: ds, rule: dr, names: new Set(names) });
    return true;
  };
  const visit = (s: ReviewSpec, r: Rule) => {
    for (const edge of directDependencies(s, r, specs, byName)) {
      if (!addFound(edge.key, edge.spec, edge.rule, edge.names)) continue;
      const subCached = dependenciesCache.get(specs)?.get(edge.spec)?.get(edge.rule);
      if (subCached && !subCached.some((d) => d.rule === rule)) {
        for (const dep of subCached) addFound(`${dep.spec.file}\0${dep.rule.key}`, dep.spec, dep.rule, dep.names);
      } else {
        visit(edge.spec, edge.rule);
      }
    }
  };
  visit(spec, rule);
  const result = [...found.values()];
  byRule.set(rule, result);
  return result;
}
/** One fingerprint for the Quint of every rule a rule relies on; undefined if it relies on none. */
const dependencyFingerprint = (deps: Dependency[]) =>
  deps.length ? short(deps.map((d) => `${d.spec.name} / ${d.rule.key}: ${fingerprint(d.rule)[1]}`).sort().join("\n")) : undefined;

/**
 * Something a person has to reconcile before the spec can be accepted. `lines` are a story's rules, or a contract's
 * `//@` lines; `cited` is where code cites a changed rule, to read again against it.
 */
export interface Pending { where: string; rule?: Rule; story?: Story; lines?: string[]; status: keyof typeof ASKS; note?: string; cited?: string[] }
const ASKS = {
  "document changed": "confirm the title, introduction and spec links",
  "story has no rules": "write one ### rule for each thing the story requires",
  "new story": "check that its rules say everything it asks for",
  "story changed": "check its rules still say everything it asks for",
  "not formalized": "add a quint block that says what the prose says",
  "new": "confirm the prose and the model say the same thing",
  "prose and model both changed": "confirm they still agree",
  "prose changed": "update the model to match, or confirm it already does",
  "model changed": "update the prose to match, or confirm it already does",
  "removed or renamed": "confirm the rule is meant to be gone",
  "new contract": "confirm its contract annotations say what the code must guarantee",
  "contract changed": "confirm its contract annotations still say what the code must guarantee",
  "contract removed": "confirm the file is no longer meant to be proved",
};
const showCited = (p: Pending) => (p.cited?.length ? `\n      cited by ${p.cited.join(", ")}: read them again against it` : "");
/** A note as it follows the status: its own leading separator kept, a bare note spaced, a blank one dropped. */
const showNote = (p: Pending) => { const note = p.note?.trim(); return note ? (note.startsWith(",") ? note : ` ${note}`) : ""; };
export const showPending = (p: Pending) => `${p.where}\n      ${p.status}${showNote(p)}: ${ASKS[p.status]}${showCited(p)}`;
/** An item the check has recorded: what moved, with no request left but to read again what cites it. */
export const showRecorded = (p: Pending) => `${p.where}\n      recorded: ${p.status}${showNote(p)}${showCited(p)}`;

export type Lock = Record<string, string[]>;
const loadedLocks = new WeakSet<Map<string, Lock>>();
/** A spec's ledger. `locks` remembers the ones read, for a caller that reads many in a row while none of them changes. */
const readLock = (root: string, file: string, locks: Map<string, Lock>): Lock => {
  const known = locks.get(file);
  if (known) return known;
  if (!loadedLocks.has(locks)) {
    loadedLocks.add(locks);
    const all = readReviewLock(root).specs;
    for (const [k, value] of Object.entries(all)) if (!locks.has(k)) locks.set(k, value);
  }
  const lock = locks.get(file) ?? {};
  locks.set(file, lock);
  return lock;
};

/** The ledger key an item to reconcile is recorded under. */
export const pendingKey = (p: Pending) => p.rule?.key ?? (p.story ? storyKey(p.story) : p.where.includes("  ") ? p.where.slice(p.where.indexOf("  ") + 2) : "@document");

export function citationLookup(root: string, precomputed?: readonly Citation[], bindings: readonly Citation[] = []) {
  let byRule: Map<string, string[]> | undefined;
  return (file: string, title: string, specs?: readonly ReviewSpec[]) => {
    if (!byRule) {
      const rows = [...(precomputed ?? citations(root)), ...bindings];
      byRule = new Map();
      const targets = rows.some((row) => row.literalHeading) ? citationTargets(specs ?? readSpecs(root)) : undefined;
      for (const row of rows) {
        const { spec, at } = row;
        const heading = citationHeading(row, targets);
        const key = `${spec}\0${heading}`;
        const locations = byRule.get(key);
        if (locations) locations.push(at);
        else byRule.set(key, [at]);
      }
    }
    return byRule.get(`${file}\0${title}`)?.slice() ?? [];
  };
}

/**
 * Stories and rules to reconcile since the review was last recorded. A rule's model is its own Quint and that of every rule it relies
 * on (see `dependencies`), so a change to a helper, a type or an imported definition flags every rule that uses it.
 */
export function pending(root: string, spec: ReviewSpec, specs: readonly ReviewSpec[] = readSpecs(root), locks = new Map<string, Lock>(), citedAt = citationLookup(root)): Pending[] {
  const lock = readLock(root, spec.file, locks);
  const out: Pending[] = [];
  const document = proseFingerprint(spec.preamble);
  if (lock["@document"]?.[0] !== document && (spec.preamble.trim() || lock["@document"]))
    out.push({ where: spec.file, status: "document changed", lines: [spec.preamble.trim()] });
  const rulesByStory = new Map<string, Rule[]>();
  const ruleKeys = new Set<string>();
  for (const r of spec.rules) {
    ruleKeys.add(r.key);
    if (r.story !== undefined) {
      const list = rulesByStory.get(r.story);
      if (list) list.push(r);
      else rulesByStory.set(r.story, [r]);
    }
  }
  const affected = (title: string, rules: Rule[]) => [...new Set([
    ...rules.flatMap((rule) => [...citedAt(spec.file, heading(rule), specs), ...citedAt(spec.file, rule.key, specs)]),
    ...citedAt(spec.file, title, specs),
  ])];
  const storyKeys = new Set<string>();
  for (const s of spec.stories) {
    const key = storyKey(s);
    storyKeys.add(key);
    const storyRules = rulesByStory.get(s.title) ?? [];
    const was = lock[key];
    const status = !storyRules.length ? "story has no rules" : !was ? "new story" : was[0] !== proseFingerprint(s.prose) ? "story changed" : undefined;
    if (status) {
      const cited = status === "story changed" ? affected(s.title, storyRules) : [];
      out.push({ where: `${spec.file}:${s.line}  ${s.title}`, story: s, status, lines: storyRules.map(heading), ...cited.length ? { cited } : {} });
    }
  }
  for (const rule of spec.rules) {
    const [prose, code] = fingerprint(rule);
    const was = lock[rule.key];
    const deps = was ? dependencies(spec, rule, specs) : [];
    const prosed = was && was[0] !== prose;
    const relied = was && was[2] !== dependencyFingerprint(deps);
    const modelled = was && (was[1] !== code || relied);
    const status = !rule.code.trim() ? "not formalized" : !was ? "new"
      : prosed && modelled ? "prose and model both changed" : prosed ? "prose changed" : modelled ? "model changed" : undefined;
    let note: string | undefined;
    if (status && relied) {
      // Name the rules it relies on whose own Quint is not what was recorded for them.
      const changed = deps.filter((d) => readLock(root, d.spec.file, locks)[d.rule.key]?.[1] !== fingerprint(d.rule)[1]);
      note = changed.length ? ` through ${changed.map((d) => `${[...d.names].join(", ")} (${d.spec === spec ? "" : `${d.spec.file}: `}${d.rule.key})`).join("; ")}`
        : was[1] === code ? (was.length < 3 ? " (what it relies on was not recorded before)" : " through a definition it relies on") : undefined;
    }
    // A way out for a secret is named whenever it is new or changed (gen/secrecy.ts).
    if (status) {
      const outlet = rule.defs.filter((d) => DECLASSIFY.test(d));
      if (outlet.length) note = `${note ?? ""}, and declassifies a secret through ${outlet.join(", ")}`;
    }
    // A rule whose meaning moved is read again with the tests and shell code that cite it, in every package.
    const cited = status?.includes("changed") ? affected(rule.story, [rule]) : [];
    if (status) out.push({ where: `${spec.file}:${rule.line}  ${rule.key}`, rule, status, note, ...cited.length ? { cited } : {} });
  }
  for (const key of Object.keys(lock))
    if (key !== "@document" && !ruleKeys.has(key) && !storyKeys.has(key)) out.push({ where: `${spec.file}  ${key}`, status: "removed or renamed" });
  return out;
}

/** Record every story and rule of a spec as reconciled. */
function reviewed(spec: Spec, specs: Spec[]): Lock {
  // One story or rule per line, in the order of the spec, so a diff of the ledger shows exactly what was re-reviewed.
  const entries = [
    ...spec.stories.map((s) => ({ line: s.line, key: storyKey(s), value: [proseFingerprint(s.prose)] })),
    ...spec.rules.map((r) => {
      const deps = dependencyFingerprint(dependencies(spec, r, specs));
      const fp = fingerprint(r);
      return { line: r.line, key: r.key, value: deps ? [fp[0], fp[1], deps] : [fp[0], fp[1]] };
    }),
  ].sort((a, b) => a.line - b.line);
  return { "@document": [proseFingerprint(spec.preamble)], ...Object.fromEntries(entries.map((e) => [e.key, e.value])) };
}

/** Record one spec while preserving the rest of the central ledger. */
export function acceptReviews(root: string, spec: Spec, specs: Spec[] = readSpecs(root)) {
  const lock = readReviewLock(root);
  lock.specs[spec.file] = reviewed(spec, specs);
  writeReviewLock(root, lock);
}

/** Deleted specs remain reviewable until the whole snapshot is accepted. */
export function pendingSpecs(root: string, specs: readonly ReviewSpec[], lock = readReviewLock(root)): Pending[] {
  const present = new Set(specs.map((s) => s.file));
  return Object.keys(lock.specs).filter((file) => !present.has(file))
    .map((file) => ({ where: file, status: "removed or renamed" }));
}

/**
 * The ledger that records the exact spec and source snapshot a check checked. Every spec, std/ libraries included, is what
 * a rule's dependencies are fingerprinted against, as `pending` does; only the project's own specs are recorded.
 */
export const reviewedLock = (root: string, specs: Spec[], src: SrcFile[], lock: ReviewLock): ReviewLock => ({
  ...lock,
  specs: Object.fromEntries(specs.filter((spec) => !isStd(spec.file)).map((spec) => [spec.file, reviewed(spec, specs)])),
  contracts: contractLedger(contracts(root, src)),
});

// --- the contracts of hand-written verified code ------------------------------------

const SOURCE_FILE_CACHE_LIMIT = 64;
const sourceFileCache = new Map<string, TS.SourceFile>();

export function parsedSourceFile(file: string, code: string): TS.SourceFile {
  const key = sha(file, code);
  const cached = sourceFileCache.get(key);
  if (cached) return cached;
  const ts = tsApi();
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  if (sourceFileCache.size >= SOURCE_FILE_CACHE_LIMIT) {
    const oldest = sourceFileCache.keys().next().value;
    if (oldest !== undefined) sourceFileCache.delete(oldest);
  }
  sourceFileCache.set(key, sf);
  return sf;
}

/**
 * The contract of a file: every `//@` comment line, under the declarations it sits in (`f: //@ requires …`), so that
 * moving an annotation from one function to another changes it. Keep every line containing `//@`, including an
 * annotation after code on the same line; source validation rejects occurrences in strings or block comments.
 */
function contractOf(file: string, code: string, absFile?: string): string[] {
  const contentKey = sha("contract-v1", file, code);
  const { value, keep } = lasting(`contract-v1 ${absFile ?? file}`, absFile ? [absFile] : [], contentKey);
  if (value !== undefined) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed) && parsed.every((line) => typeof line === "string")) return parsed;
    } catch { /* recompute below */ }
  }
  const ts = tsApi();
  const sf = parsedSourceFile(file, code);
  const named = (n: TS.Node): string | undefined =>
    // A local variable is not a declaration a contract is about; a constant of the file is.
    ts.isVariableStatement(n) ? (ts.isSourceFile(n.parent) ? n.declarationList.declarations.map((d) => d.name.getText(sf)).join(", ") : undefined)
    : (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)
      || ts.isPropertyDeclaration(n) || ts.isPropertySignature(n)) && n.name ? n.name.getText(sf) : undefined;
  /** The names of the declarations around a position, outermost first; a comment belongs to the declaration it leads. */
  const owners = (at: number): string[] => {
    const chain: string[] = [];
    for (let n: TS.Node | undefined = sf; n; ) {
      const inner: TS.Node | undefined = n.getChildren(sf).find((c) => c.getFullStart() <= at && at < c.getEnd());
      const name = inner && named(inner);
      if (name) chain.push(name);
      n = inner;
    }
    return chain;
  };
  const out: string[] = [];
  let at = 0;
  for (const line of code.split("\n")) {
    const text = line.trim();
    if (line.includes("//@")) {
      const owner = owners(at + line.indexOf("//@")).join(".");
      out.push(owner ? `${owner}: ${text}` : text);
    }
    at += line.length + 1;
  }
  keep(JSON.stringify(out));
  return out;
}
const contractCache = new WeakMap<object, string[]>();
/** The contract of every proved src file, under its path from the root: `src/x.ts`, or `apps/app/src/x.ts` in an owner. */
export const contracts = (root: string, src = readSrc(root)) => new Map(src.filter((u) => u.ts || u.python).map((u) => {
  let cached = contractCache.get(u);
  if (!cached) {
    cached = u.python?.lines ?? contractOf(u.file, u.code, path.join(root, u.file));
    contractCache.set(u, cached);
  }
  return [u.file, cached] as const;
}));
/** What the ledger records of every contract: a fingerprint of its lines. */
const contractLedger = (now: ReturnType<typeof contracts>) =>
  Object.fromEntries([...now].map(([file, lines]) => [file, short(lines.join("\n"))]));

/** The `//@` contracts in src/ that are new, changed or gone since the review was last recorded. A file that loses every `//@` is gone. */
export function pendingContracts(root: string, src = readSrc(root), { contracts: lock } = readReviewLock(root)): Pending[] {
  const now = contracts(root, src);
  const ledger = contractLedger(now);
  const out: Pending[] = [];
  for (const [file, lines] of now) {
    const status = !(file in lock) ? "new contract" : lock[file] !== ledger[file] ? "contract changed" : undefined;
    if (status) out.push({ where: file, status, lines });
  }
  for (const file of Object.keys(lock)) if (!now.has(file)) out.push({ where: file, status: "contract removed" });
  return out;
}

/** Record the `//@` contract of every proved src file as reconciled. */
export function acceptContracts(root: string, src = readSrc(root)) {
  const lock = readReviewLock(root);
  lock.contracts = contractLedger(contracts(root, src));
  writeReviewLock(root, lock);
}

/**
 * Both halves of every rule that has moved, the text and rules of every story that has, and the lines of every new or
 * changed contract, so that whoever reconciles them compares rather than guesses.
 */
export const moved = (todo: Pending[]): string[] => todo.flatMap(({ where, rule, story, lines, status, note }) =>
  rule && (status === "new" || status.includes("changed")) ? [`    "${rule.key}" (${status}${note ?? ""})\n      its prose:\n${indent(rule.prose.trim() || "(only the heading)", 8)}\n      its Quint:\n${indent(rule.code.trim(), 8)}`]
  : story && status !== "story has no rules" ? [`    "${story.title}" (${status})\n      its text:\n${indent(story.prose.trim() || "(only the heading)", 8)}\n      its rules:\n${indent((lines ?? []).join("\n"), 8)}`]
  : !story && lines ? [`    ${where} (${status})\n      ${status === "document changed" ? "its document" : where.endsWith(".py") ? "its #@ lines" : "its //@ lines"}:\n${indent(lines.join("\n"), 8)}`]
  : []);

export function writeLedger(root: string, ledger: Record<string, Accepted>, lock = readReviewLock(root)) {
  writeReviewLock(root, { ...lock, unproved: ledger });
}
