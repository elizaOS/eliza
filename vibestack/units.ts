import fs from "node:fs";
import path from "node:path";
import type * as TS from "typescript";
import { isExcludedSpecPath, loadConfig } from "./config.ts";
import { generate, kindModel, type Model, type Origin } from "./gen.ts";
import { writeConformance } from "./conform.ts";
import { refusalFile, simulated, witnessFile } from "./gen/harness.ts";
import { kindOf, reflectFile } from "./gen/kinds.ts";
import type { Held } from "./kinds.ts";
import { fail } from "./gen/types.ts";
import type { Unit } from "./prove.ts";
import { isKind, modules, originalColumn, type Spec } from "./parse.ts";
import { defines, parsedSourceFile } from "./review.ts";
import { act, type Ran } from "./action.ts";
import type { Memory } from "./cache.ts";
import { lasting } from "./installed.ts";
import { escapeRegex } from "./run.ts";
import { plainText } from "./scan.ts";
import { areaDirs, codeDirOf, codeDirs, filesUnder, manifest, readSrc, sha, SIMULATIONS, tsApi, writeWhole, type SrcFile } from "./util.ts";
import { effectAdapter } from "./gen/vibe.ts";
import { reactHook } from "./gen/react.ts";

const ANNOTATIONS = ["backend", "pure", "requires", "ensures", "invariant", "decreases", "type", "ghost", "assert"];

/**
 * The files each project's generation wrote, by its root. A file is written only when its text changed, so that what
 * watches gen/ hears of what changed alone; what the generation did not write is swept away (`mirrorGen`).
 */
const generations = new Map<string, Set<string>>();
const stagedCopies = new Map<string, ReadonlyMap<string, string>>();
function put(root: string, file: string, text: string, staged?: Map<string, string>): boolean {
  if (staged) {
    staged.set(file, text);
    return false;
  }
  generations.get(root)?.add(file);
  let was: string | undefined;
  try { was = fs.readFileSync(file, "utf8"); } catch { was = undefined; }
  if (was === text) return false;
  writeWhole(file, text);
  return true;
}

/** The name in each gen/ of its copy of machine.ts: what the generated machines of its package share when the program runs. */
const MACHINE = "_machine.ts";
const machineText = fs.readFileSync(path.join(import.meta.dirname, "machine.ts"), "utf8");

/**
 * gen/ holds TypeScript that Node loads as ES modules, whatever the project's package.json says: a project whose
 * package.json says `"type": "commonjs"` would otherwise fail to load every generated module. Beside its modules is
 * its own copy of machine.ts (`MACHINE`), which its adapters import, and its code too, from its own gen/ alone: what
 * a package publishes then carries the runtime its proofs and senders belong to, and imports no package for it.
 */
function genDir(root: string, staged?: Map<string, string>): string {
  const dir = path.join(root, "gen");
  if (!staged) fs.mkdirSync(dir, { recursive: true });
  put(root, path.join(dir, "package.json"), `${JSON.stringify({ type: "module" })}\n`, staged);
  put(root, path.join(dir, MACHINE), machineText, staged);
  return dir;
}

/**
 * Write what a generation staged, only the files whose text changed, and return them. gen/traces, the simulations'
 * scratch (simulate.ts), is cleared only when a file changed: then a model may have, and what was simulated of it is stale.
 */
export function publishGen(root: string, staged: ReadonlyMap<string, string>, clearTraces = true): string[] {
  const changed = new Map<string, string | undefined>();
  const dir = path.join(root, "gen");
  const existed = fs.existsSync(dir);
  let undo: string | undefined;
  try {
    for (const [file, text] of staged) {
      let previous: string | undefined;
      try { previous = fs.readFileSync(file, "utf8"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (previous === text) continue;
      let saved: string | undefined;
      if (previous !== undefined) {
        undo ??= fs.mkdtempSync(path.join(dir, ".undo-"));
        saved = path.join(undo, path.basename(file));
        try { fs.linkSync(file, saved); } catch { fs.renameSync(file, saved); }
      }
      changed.set(file, saved);
      writeWhole(file, text);
    }
    if (clearTraces && changed.size) fs.rmSync(path.join(root, SIMULATIONS), { recursive: true, force: true });
  } catch (error) {
    for (const [file, previous] of changed) {
      if (previous) fs.renameSync(previous, file);
      else fs.rmSync(file, { force: true });
    }
    if (!existed) fs.rmSync(dir, { recursive: true, force: true });
    if (undo) fs.rmSync(undo, { recursive: true, force: true });
    throw error;
  }
  if (undo) fs.rmSync(undo, { recursive: true, force: true });
  generations.set(root, new Set(staged.keys()));
  stagedCopies.set(root, staged);
  return [...changed.keys()];
}

/** Quint's errors, at their places in the Markdown: tangling keeps line numbers. */
function typeErrors(spec: Spec, ir: any, out: string, specs: Spec[]): Error {
  const errors = (ir?.errors ?? []).map((e: any) => {
    const at = e.locs?.[0];
    const owner = specs.find((s) => s.name === path.basename(at?.source ?? "", ".qnt")) ?? spec;
    const col = at && originalColumn(owner.tangled, owner.qnt, at.start.line, at.start.col);
    return at ? `${owner.file}:${at.start.line + 1}${col === undefined ? "" : `:${col + 1}`}  ${e.explanation}` : e.explanation;
  });
  return new Error(errors.join("\n") || out);
}

/** The model of a spec, from Quint's typed IR: gen/<name>.ts and its simulation harness. `models` receives it. */
export function generated(root: string, spec: Spec, ir: any, models: Map<string, Model>, staged?: Map<string, string>): Model {
  const dir = genDir(root, staged);
  const top = new Set<string>((ir.modules?.find((m: any) => m.name === spec.name)?.declarations ?? [])
    .filter((d: any) => d.kind === "def" || d.kind === "typedef").map((d: any) => d.name));
  const assigned = new Set(spec.rules.flatMap(defines));
  const untracked = [...top].find((name) => !assigned.has(name) && !spec.builtins.includes(name));
  if (untracked) {
    const rule = spec.rules.find((r) => r.locals.includes(untracked));
    throw new Error(`${spec.file}:${rule?.line ?? 1}: \`${untracked}\` is a top-level definition with no rule assignment; start it on its own line in the same column as the definition above it`);
  }
  if (isKind(spec)) {
    const state = (ir.modules?.find((m: any) => m.name === spec.name)?.declarations ?? []).find((d: any) => d.kind === "def" && d.name === "initial");
    if (state) throw new Error(`${spec.file}: a spec under kinds/ is a kind, which holds no machine of its own; move its \`initial\` and transitions to a spec outside kinds/`);
    const kind = kindModel(spec.name, spec.file, spec.imports, kindOf(spec, ir));
    models.set(spec.name, kind);
    return kind;
  }
  const origins = new Map<string, Origin>();
  for (const r of spec.rules) for (const d of r.defs) origins.set(d, { rule: r.key, line: r.line });
  const model = generate(ir, spec.name, spec.file, (d) => origins.get(d), models);
  const write = (name: string, text: string) => put(root, path.join(dir, name), text, staged);
  write(`${spec.name}.run.qnt`, model.harness);
  if (model.guardHarness) write(`${spec.name}.guard.run.qnt`, model.guardHarness);
  if (model.witness) write(witnessFile(spec.name), model.witness.harness);
  if (model.refusal) write(refusalFile(spec.name), model.refusal.harness);
  // A spec that holds instances has its module written once they are checked, with them in it (`instantiated`).
  if (!spec.instances.length) {
    write(`${spec.name}.ts`, model.ts);
    writeFaces(root, root, dir, spec, model.ts, staged);
  }
  if (model.opaques.length) write(`${spec.name}.sim.qnt`, simulated(spec.qnt, model.opaques));
  writeConformance(model, write);
  models.set(spec.name, model);
  return model;
}

/**
 * The module of a spec whose instances were checked (kinds.ts): gen/<name>.ts with each instance as a constant after
 * the spec's own definitions, its faces, and gen/<name>.reflect.qnt, the Quint that was checked.
 */
export function instantiated(root: string, spec: Spec, model: Model, held: Held, staged?: Map<string, string>): Model {
  const dir = genDir(root, staged);
  model.ts = [model.ts.trimEnd(), ...held.ts, ""].join("\n");
  // Code proved beside the module reads it as gen/<name>.ts has it, instances included; a proof bundle's prefixed copies need none.
  const render = model.render;
  model.render = (prefix, docs) => (prefix ? render(prefix, docs) : [render(prefix, docs).trimEnd(), ...held.ts, ""].join("\n"));
  put(root, path.join(dir, `${spec.name}.ts`), model.ts, staged);
  put(root, path.join(dir, reflectFile(spec.name)), held.reflect, staged);
  writeFaces(root, root, dir, spec, model.ts, staged);
  return model;
}

/** Takes back what a generation staged for a spec that turned out not to be valid, so that its last modules stay. */
export function unstaged(root: string, name: string, staged: Map<string, string>) {
  const dir = path.join(root, "gen");
  for (const file of [...staged.keys()]) if (path.dirname(file) === dir && path.basename(file).startsWith(`${name}.`)) staged.delete(file);
}

interface PackageFaceInfo { pkg: ReturnType<typeof manifest>; ns: string; hasReact: boolean }
const faceInfoCache = new Map<string, { stamp: string; info: PackageFaceInfo }>();
function packageFaceInfo(dir: string): PackageFaceInfo {
  const pkgPath = path.join(dir, "package.json");
  const stat = fs.statSync(pkgPath, { bigint: true, throwIfNoEntry: false });
  const at = stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : "";
  const cached = faceInfoCache.get(dir);
  if (cached && cached.stamp === at) return cached.info;
  const pkg = manifest(dir);
  const hasReact = ["dependencies", "devDependencies", "peerDependencies"].some((kind) => pkg[kind]?.react);
  const info = { pkg, ns: namespace(dir, pkg.name), hasReact };
  if (!faceInfoCache.has(dir) && faceInfoCache.size >= 64) faceInfoCache.clear();
  faceInfoCache.set(dir, { stamp: at, info });
  return info;
}

/**
 * Into `to`, the gen/ of the package in `dir`, what gen/<name>.ts (`text`) is for its shell: the Effect adapter, whose
 * `Machine` key carries the package's name, and the React hook where the package depends on react.
 */
function writeFaces(root: string, dir: string, to: string, spec: Spec, text: string, staged?: Map<string, string>, info = packageFaceInfo(dir)): string[] {
  const faces = new Map([[path.join(to, `${spec.name}.effect.vibe`), effectAdapter(spec.name, spec.file, text, info.ns)]]);
  const hook = info.hasReact && reactHook(spec.name, spec.file, text);
  if (hook) faces.set(path.join(to, `${spec.name}.react.ts`), hook);
  return [...faces].filter(([file, face]) => put(root, file, face, staged)).map(([file]) => file);
}

/**
 * What tells the `Machine` services of one package from another's (gen/vibe.ts): the package's name, or else its path
 * from the workspace or repository root, "." for that root, or its directory's name where there is neither. Never
 * where a checkout happens to be, which would differ from one machine to the next in generated and built code.
 */
function namespace(dir: string, name: unknown): string {
  if (typeof name === "string" && name) return name;
  const real = fs.realpathSync(dir);
  for (let up = real; ; up = path.dirname(up)) {
    if (["pnpm-workspace.yaml", ".git"].some((f) => fs.existsSync(path.join(up, f)))) return path.relative(up, real).split(path.sep).join("/") || ".";
    if (up === path.dirname(up)) return path.basename(real);
  }
}

/**
 * Each owner's gen/, and each of its companions' (util.ts, `specCompanionPaths`), from the root's: the modules of its
 * specs and of every spec they import, under the root's module names, with the types their drivers are written to, so
 * that a package imports only from its own gen/. The Effect adapter and the React hook are written for each such
 * package (`writeFaces`), under its own name: a companion's `Machine` services are never the owner's.
 * A spec that is not valid keeps the modules its last generation wrote (`keepLast`). This ends a generation and returns
 * the files it changed: what it did not write or keep, in the root's gen/ or an owner's, is removed, so that nothing
 * stale survives a rename; but for gen/traces, where this check's simulations write what they run (simulate.ts), still
 * running as this does, and which the next check begins by removing, and for gen/proof, which the proof stage keeps to
 * the units it proves (pipeline.ts, `proofStage`), so that a check that proves nothing again writes nothing there.
 */
export function mirrorGen(root: string, specs: Spec[], scope?: { scratch: string; ownerDirs: string[] }, inMemory?: ReadonlyMap<string, string>): string[] {
  const output = scope?.scratch ?? root;
  const cachedText = inMemory ?? stagedCopies.get(output);
  const wrote: string[] = [];
  const written = generations.get(output) ?? new Set<string>();
  generations.set(output, written);
  written.add(path.join(output, SIMULATIONS));
  written.add(path.join(output, "gen", "proof"));
  const sweep = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir)) {
      if (written.has(path.join(dir, f))) continue;
      fs.rmSync(path.join(dir, f), { recursive: true, force: true });
      wrote.push(path.join(dir, f));
    }
    if (!fs.readdirSync(dir).length) fs.rmSync(dir, { recursive: true });
  };
  const from = path.join(output, "gen");
  sweep(from);
  const byName = new Map(specs.map((s) => [s.name, s]));
  const rootsByOwner = new Map<string, string[]>();
  for (const dir of scope ? scope.ownerDirs : codeDirs(root).filter(Boolean)) rootsByOwner.set(dir, []);
  if (rootsByOwner.size) for (const spec of specs) for (const dir of areaDirs(root, spec.file)) rootsByOwner.get(`${dir}/`)?.push(spec.name);
  const fromFiles = fs.existsSync(from) ? fs.readdirSync(from) : [];
  for (const [dir, roots] of rootsByOwner) {
    const needed = new Set<string>();
    const need = (name: string) => { if (!needed.has(name)) { needed.add(name); byName.get(name)?.imports.forEach(need); } };
    for (const name of roots) need(name);
    const to = path.join(root, dir, "gen");
    const files = fromFiles.filter((f) => needed.has(f.match(/^(\w+)\.(?:ts|conformance\.ts)$/)?.[1] ?? ""));
    const ownerStaged = new Map<string, string>();
    const copied = new Map<string, string>();
    if (files.length) {
      for (const f of [...files, "package.json", MACHINE, ...files.some((f) => f.endsWith(".conformance.ts")) ? ["_conformance.ts"] : []]) {
        const srcPath = path.join(from, f);
        const text = cachedText?.get(srcPath) ?? fs.readFileSync(srcPath, "utf8");
        copied.set(f, text);
        ownerStaged.set(path.join(to, f), text);
      }
      const ownerDir = path.join(root, dir);
      const info = packageFaceInfo(ownerDir);
      for (const spec of specs) {
        const tsText = copied.get(`${spec.name}.ts`);
        if (tsText !== undefined) writeFaces(output, ownerDir, to, spec, tsText, ownerStaged, info);
      }
      if (ownerStaged.size) {
        fs.mkdirSync(to, { recursive: true });
        for (const [file, text] of ownerStaged) {
          if (put(output, file, text)) wrote.push(file);
        }
      }
    }
    sweep(to);
  }
  generations.delete(output);
  stagedCopies.delete(output);
  return wrote;
}

/**
 * The modules a spec's last generation wrote to gen/, kept by the generation running now, which could not generate them
 * again: the spec is not valid. An application running from gen/ keeps its last good module while the spec is edited,
 * and no stage reads it, since a check stops at the model.
 */
export function keepLast(output: string, name: string) {
  const dir = path.join(output, "gen");
  const written = generations.get(output);
  if (written && fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) if (f.startsWith(`${name}.`)) written.add(path.join(dir, f));
}

/**
 * What a module that imports this one reads of it when Quint typechecks the two: each top-level declaration without
 * the body of a definition or an assumption, with the type and the effect Quint inferred for it, the variables each
 * scheme quantifies renamed in the order they appear, and no ids, which shift with any edit above them. Undefined when
 * Quint's output lacks the effects, or when the module declares a `const`, which an instance overrides with its own value.
 */
function signatureOf(output: any, name: string): string | undefined {
  const module = output?.modules?.find((m: any) => m?.name === name);
  if (!Array.isArray(module?.declarations) || !output.types || !output.effects || module.declarations.some((d: any) => d?.kind === "const")) return undefined;
  const canonical = (value: unknown, bound: string[] = []) => {
    const renamed = new Map<string, string>();
    const walk = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(walk);
      if (!v || typeof v !== "object") return v;
      const node: Record<string, unknown> = Object.fromEntries(Object.entries(v).filter(([k]) => k !== "id").sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, walk(x)]));
      if ((node.kind === "var" || node.kind === "variable") && typeof node.name === "string" && bound.includes(node.name)) {
        if (!renamed.has(node.name)) renamed.set(node.name, `#${renamed.size}`);
        node.name = renamed.get(node.name);
      }
      return node;
    };
    return JSON.stringify(walk(value)) ?? "";
  };
  return sha(...module.declarations.map((d: any) => {
    const type = output.types[d.id];
    const effect = output.effects[d.id];
    return [
      canonical({ ...d, expr: undefined, assumption: undefined }),
      canonical(type?.type, [...type?.typeVariables ?? [], ...type?.rowVariables ?? []]),
      canonical(effect?.effect, [...effect?.effectVariables ?? [], ...effect?.entityVariables ?? []]),
    ].join("\0");
  }).sort());
}

/** A spec as Quint typechecked it: its own module and the types of its expressions, and its `signatureOf` when known. */
interface Typed { ir: { modules: unknown[]; types: Record<string, unknown> }; signature?: string }

/**
 * What is remembered of Quint's typecheck of the module `name` (`typecheckAll`): the module, the type of each of its
 * nodes, and its `signatureOf`. A type keeps no ids, and Quint's fresh type variables (`_t<n>`) are numbered again in
 * the order they appear: both count what Quint read before, the bodies of the modules imported too, while a typecheck
 * is remembered under only their signatures, so it must be what any typecheck under them gives. Undefined when the
 * output has errors or no such module.
 */
function projectionOf(output: any, name: string): Typed | undefined {
  if (!Array.isArray(output?.modules) || !output.types || typeof output.types !== "object" || output.errors?.length) return undefined;
  const module = output.modules.find((m: any) => m?.name === name);
  if (!Array.isArray(module?.declarations)) return undefined;
  const ids = new Set<number>();
  const nodes: unknown[] = [module];
  while (nodes.length) {
    const node = nodes.pop();
    if (!node || typeof node !== "object") continue;
    if ("id" in node && typeof node.id === "number" && Object.hasOwn(output.types, node.id)) ids.add(node.id);
    nodes.push(...Object.values(node));
  }
  const fresh = new Map<string, string>();
  const renamed = (variable: string) => /^_t\d+$/.test(variable) ? fresh.get(variable) ?? fresh.set(variable, `_t${fresh.size}`).get(variable)! : variable;
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (!value || typeof value !== "object") return value;
    const node = Object.fromEntries(Object.entries(value).flatMap(([k, v]) => k === "id" ? []
      : [[k, (k === "typeVariables" || k === "rowVariables") && Array.isArray(v) ? v.map(renamed) : canonical(v)]]));
    if (node.kind === "var" && typeof node.name === "string") node.name = renamed(node.name);
    return node;
  };
  const types = Object.fromEntries([...ids].sort((a, b) => a - b).map((id) => [id, canonical(output.types[id])]));
  return { ir: { modules: [module], types }, signature: signatureOf(output, name) };
}

/** What a remembered typecheck holds, by the code that makes it. */
const PROJECTION = `model-module-v4 ${sha(projectionOf.toString(), signatureOf.toString())}`;

/**
 * Quint's typed IR of every spec, typechecked without blocking, or remembered: it depends only on the Quint of the
 * spec and on the signature of each module it imports (`signatureOf`), or that module's Quint when it has none
 * (action.ts). A spec is typechecked once the modules it imports are, when `specs` has each after them as `readSpecs`
 * does, so an edit inside a body that leaves a module's signature alone typechecks that module only; what is simulated
 * and proved is still keyed by the Quint itself (`projectionOf` keeps what is remembered to what that key decides). Each
 * promise rejects with the errors of its spec. This begins a generation of gen/ (`mirrorGen` ends it); gen/<name>.qnt
 * is written for every spec, since the simulation harness imports it.
 */
export function typecheckAll(memory: Memory, specs: Spec[], output = memory.root, staged?: Map<string, string>): Map<string, Promise<any>> {
  if (!staged) {
    generations.set(output, new Set());
    fs.rmSync(path.join(output, SIMULATIONS), { recursive: true, force: true });
  }
  const dir = genDir(output, staged);
  for (const spec of specs) put(output, path.join(dir, `${spec.name}.qnt`), spec.qnt, staged);
  const checked = new Map<string, Promise<Typed>>();
  for (const spec of specs) {
    const own = `${spec.name}.qnt`;
    const inputs = modules(spec, specs);
    const below = Object.keys(inputs).filter((f) => f !== own).map((f) => [f, checked.get(f.slice(0, -".qnt".length))] as const);
    const typed = (async (): Promise<Typed> => {
      for (const [file, imported] of below) {
        const signature = await imported?.then((t) => t.signature, () => undefined);
        if (signature) inputs[file] = { text: inputs[file].text, key: `signature ${signature}` };
      }
      let projected: Typed | undefined;
      const readIr = (text?: string) => {
        try { return text === undefined ? undefined : JSON.parse(text); } catch { return undefined; }
      };
      const encode = (value: unknown) => {
        if (!value || typeof value !== "object" || !("ok" in value) || value.ok !== true || !("files" in value) ||
            !value.files || typeof value.files !== "object" || !("ir.json" in value.files) || typeof value.files["ir.json"] !== "string") return undefined;
        projected = projectionOf(readIr(value.files["ir.json"]), spec.name);
        if (!projected) return undefined;
        const { signature } = projected;
        return { ok: true, status: 0, out: "", stderr: "", files: signature ? { signature } : {}, projectedIr: projected.ir };
      };
      const actionProjection = { version: PROJECTION, encode };
      const ran = await act({ ...memory, actionProjection }, "simulator", ["typecheck", "--out", "ir.json", own], { tempPrefix: "vibestack-typecheck-" }, inputs);
      const cached = (ran as Ran & { projectedIr?: Typed["ir"] }).projectedIr;
      if (ran.ok && cached) return { ir: cached, signature: ran.files.signature };
      const said = projected ? undefined : readIr(ran.files["ir.json"]);
      const kept = projected ?? projectionOf(said, spec.name);
      if (!ran.ok || !kept) throw typeErrors(spec, said, ran.out, specs);
      return { ir: kept.ir, signature: kept.signature ?? ran.files.signature };
    })();
    typed.catch(() => {});
    checked.set(spec.name, typed);
  }
  return new Map([...checked].map(([name, typed]) => {
    const ir = typed.then((t) => t.ir);
    ir.catch(() => {}); // a spec that is not valid is reported in its turn, not as an unhandled rejection
    return [name, ir] as const;
  }));
}

const proofFileOf = (m: Model) => m.source.replace(/\.md$/, ".proof.dfy");
const definesAnything = (m: Model) => m.exports.types.length > 0 || m.exports.values.length > 0;

/**
 * LemmaScript verifies one file at a time and does not carry definitions across
 * imports, so every unit is proved as a bundle: what it imports, then itself.
 * An imported module comes with its names prefixed by the module's name and
 * without its own obligations, which are proved once, in its own unit; that
 * keeps the cost of a proof proportional to the module, not to everything
 * beneath it. What an imported module's own unit proved (each clause of its
 * `_ensures` lemmas) is offered to the unit's proof file as a lemma; nothing
 * else of it is.
 *
 * A unit may have a proof file: spec/<name>.proof.dfy for a spec,
 * src/<path>.proof.dfy for src/<path>.ts.
 *
 * A spec that defines no type or value of its own, prose only or imports
 * only, has no unit: it gives LemmaScript and Dafny nothing to check.
 */
export function proofUnits(root: string, models: Model[], srcFiles: SrcFile[] = readSrc(root)): Unit[] {
  const byName = new Map(models.map((m) => [m.name, m]));
  const withoutImports = (text: string, file: TS.SourceFile) => {
    const ts = tsApi();
    // `export … from` loads a module as surely as `import` does.
    const imports = file.statements.filter((d): d is TS.ImportDeclaration | TS.ExportDeclaration => ts.isImportDeclaration(d) || (ts.isExportDeclaration(d) && !!d.moduleSpecifier));
    const kept = imports.reduceRight((rest, d) => rest.slice(0, d.getFullStart()) + rest.slice(d.getEnd()), text);
    return { kept, from: imports.map((d) => (d.moduleSpecifier as TS.StringLiteral).text) };
  };
  const withoutObligations = (text: string) => text.replace(/^\s*\/\/@ ensures .*\n/gm, "");
  const docRegexCache = new Map<string, RegExp>();
  const withoutDocsOf = (text: string, source: string) => {
    let re = docRegexCache.get(source);
    if (!re) docRegexCache.set(source, re = new RegExp(`^\\/\\*\\* [^\\n]* \\(${escapeRegex(source)}\\) \\*\\/\\n`, "gm"));
    return text.replace(re, "");
  };
  const renderings = new Map<string, string>();
  const rendered = (name: string, prefix: string) => {
    const key = `${name}:${prefix}`;
    const known = renderings.get(key);
    if (known !== undefined) return known;
    const text = byName.get(name)!.render(prefix, true);
    renderings.set(key, text);
    return text;
  };
  const doclessRenderings = new Map<string, string>();
  const renderedWithoutDocs = (name: string, prefix: string) => {
    const key = `${name}:${prefix}`;
    let known = doclessRenderings.get(key);
    if (known === undefined) {
      known = withoutDocsOf(rendered(name, prefix), byName.get(name)!.source);
      doclessRenderings.set(key, known);
    }
    return known;
  };
  const depRenderings = new Map<string, string>();
  const depDoclessRenderings = new Map<string, string>();
  const asDependency = (name: string) => {
    let known = depRenderings.get(name);
    if (known === undefined) {
      known = withoutObligations(rendered(name, `${name}_`));
      depRenderings.set(name, known);
    }
    return known;
  };
  const asDependencyWithoutDocs = (name: string) => {
    let known = depDoclessRenderings.get(name);
    if (known === undefined) {
      known = withoutDocsOf(asDependency(name), byName.get(name)!.source);
      depDoclessRenderings.set(name, known);
    }
    return known;
  };
  /** The modules a module needs beside it, dependencies first. */
  const needsCache = new Map<string, string[]>();
  const needs = (m: Model): string[] => {
    const cached = needsCache.get(m.name);
    if (cached) return cached;
    const seen = new Set<string>();
    const order: string[] = [];
    const visit = (cur: Model) => {
      for (const dep of cur.imports) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        visit(byName.get(dep)!);
        order.push(dep);
      }
    };
    visit(m);
    needsCache.set(m.name, order);
    return order;
  };
  /** The definitions whose `_ensures` lemma a module's own unit proves (gen/typescript.ts). */
  const proving = (m: Model) => [...m.laws.map((l) => l.name), ...(m.stateType ? [...m.transitions.map((t) => t.name), "step", "initialHolds"] : [])];
  /** Modules placed beside a unit, each with the prefix the unit spells it with: their text with their obligations, and those lemmas. */
  const imported = (beside: [string, string][]): Unit["imports"] => ({
    get text() { return beside.map(([n, prefix]) => renderedWithoutDocs(n, prefix)).join("\n"); },
    lemmas: beside.flatMap(([n, prefix]) => proving(byName.get(n)!).map((def) => ({ fn: `${prefix}${def}`, def, from: `${n}.ts` }))),
  });
  const prefixed = (names: string[]) => names.map((n): [string, string] => [n, `${n}_`]);
  /** What a unit takes on trust from its module's opaque functions: their types, and the laws stated with them. */
  const assumptions = (m: Model | undefined) => ({ externs: m?.opaques.map((o) => o.name) ?? [], assumed: m?.opaques.flatMap((o) => o.laws.map((l) => l.name)) ?? [] });
  const units: Unit[] = models.filter(definesAnything).map((m) => {
    const deps = needs(m);
    const imp = imported(prefixed(deps));
    const unitObj: Unit = {
      unit: `${m.name}.ts`,
      get text() { return [...deps.map(asDependency), rendered(m.name, "")].join("\n"); },
      get meaning() { return [...deps.map(asDependencyWithoutDocs), renderedWithoutDocs(m.name, "")].join("\n"); },
      src: false,
      proofFile: proofFileOf(m),
      imports: imp,
      // Proved against the definitions of what it imports, never against their obligations; but the abstract rules
      // carry over to a refining spec only as far as the machine it refines proved them (SPEC.md, "Refinement").
      rests: m.refines ? [`${m.refines.of.module}.ts`] : [],
      ...assumptions(m),
      transitions: m.stateType ? m.transitions.map((t) => ({ name: t.name, params: t.params.map((p) => p.name) })) : undefined,
    };
    return unitObj;
  });

  const other = srcFiles.find((u) => !u.ts);
  if (other) throw new Error(`${other.file}: \`//@\` appears in it, but only .ts files under src/ are proved; rename it to .ts or remove the annotations`);
  const modelsByPackage = new Map<string, Map<string, string>>();
  const genLookupFor = (dir: string) => {
    let lookup = modelsByPackage.get(dir);
    if (!lookup) {
      lookup = new Map(models.map((m) => [path.join(root, `${dir}gen/${m.name}.ts`), m.name]));
      modelsByPackage.set(dir, lookup);
    }
    return lookup;
  };
  for (const { file: f, code } of srcFiles.filter((u) => u.ts)) {
    // Wherever `//@` appears, even after other text on the line, LemmaScript may read it.
    const used = [...code.matchAll(/\/\/@\s*([\w-]*)/g)].map((m) => m[1]);
    const refused = used.find((k) => !ANNOTATIONS.includes(k));
    if (refused !== undefined) throw new Error(`${f}: \`//@ ${refused}\` is not allowed; verified code may only use ${ANNOTATIONS.join(", ")}`);
    if (/\bimport\s*\(|\brequire\s*\(/.test(code)) throw new Error(`${f}: verified code may not load other code with import() or require()`);
    const absFile = path.join(root, f);
    const cacheKey = sha("verified-src-v1", f, code);
    const { value: cachedParsed, keep } = lasting(`verified-src-v1 ${absFile}`, [absFile], cacheKey);
    let parsedSrc: { kept: string; from: string[] } | undefined;
    if (cachedParsed !== undefined) {
      try {
        const obj: unknown = JSON.parse(cachedParsed);
        if (obj && typeof obj === "object" && "kept" in obj && typeof obj.kept === "string"
          && "from" in obj && Array.isArray(obj.from) && obj.from.every((x) => typeof x === "string")) {
          parsedSrc = { kept: obj.kept, from: obj.from };
        }
      } catch { /* recompute below */ }
    }
    if (!parsedSrc) {
      const sf = checkVerifiedSource(f, code);
      parsedSrc = withoutImports(code, sf);
      keep(JSON.stringify(parsedSrc));
    }
    const { kept, from } = parsedSrc;
    const ownGen = genLookupFor(codeDirOf(f));
    const deps = from.map((spec) => {
      // The gen/ of the file's own package: the root's, or the one an owner is given (mirrorGen).
      const target = path.resolve(root, path.dirname(f), spec);
      return ownGen.get(target) ?? fail(`${f}: verified code may only import generated modules (gen/<name>.ts), not ${spec}`);
    });
    if (new Set(deps).size > 1) throw new Error(`${f}: verified code may import one generated module; put what it needs from the others into that module's spec`);
    // The module it imports sits beside it under its own names, as the code refers to them.
    const d = deps[0];
    const depModel = d ? byName.get(d)! : undefined;
    const depNeeds = depModel ? needs(depModel) : [];
    const imp = imported(d ? [...prefixed(depNeeds), [d, ""]] : []);
    units.push({
      requires: used.filter((k) => k === "requires").length,
      unit: f.replaceAll("/", "-"),
      get text() {
        const beside = depModel ? [...depNeeds.map(asDependency), withoutObligations(rendered(depModel.name, ""))] : [];
        return [...beside, `// ---- ${f} ----`, kept].join("\n");
      },
      // The hand-written code exactly as it is: only what the tools generated is read without its citations.
      get meaning() {
        const beside = depModel ? [...depNeeds.map(asDependencyWithoutDocs), withoutDocsOf(withoutObligations(rendered(depModel.name, "")), depModel.source)] : [];
        return [...beside, `// ---- ${f} ----`, kept].join("\n");
      },
      src: true,
      proofFile: f.replace(/\.ts$/, ".proof.dfy"),
      imports: imp,
      rests: depModel ? [...depNeeds, d].map((m) => `${m}.ts`) : [],
      ...assumptions(depModel),
    });
  }
  const seenUnits = new Set<string>();
  for (const u of units) {
    if (seenUnits.has(u.unit)) throw new Error(`two files would be proved under the name ${u.unit}; rename one of them`);
    seenUnits.add(u.unit);
  }
  return units;
}

/**
 * Refuse in hand-written verified code what the proof would read one way and Node another: a renamed, default or
 * namespace import, an export other than of a function, constant, type or interface declared in the file, any other
 * top-level statement (LemmaScript does not model one, though Node runs it), and a `//@` that is not in a `//`
 * comment (one in a block comment or a string is not an annotation, though it looks like one), and the names `Std` and
 * `ProofLib`, which the proof gives to Dafny's libraries. And NUL, which no source needs.
 */
export function checkVerifiedSource(file: string, code: string): TS.SourceFile {
  const ts = tsApi();
  const sf = parsedSourceFile(file, code);
  const refuse = (at: number, why: string): never => { throw new Error(`${file}:${sf.getLineAndCharacterOfPosition(at).line + 1}: ${why}`); };
  plainText(file, code);
  for (const s of sf.statements) {
    const modifier = (ts.canHaveModifiers(s) ? ts.getModifiers(s) ?? [] : []).find((m) => m.kind !== ts.SyntaxKind.ExportKeyword);
    if (modifier) refuse(modifier.getStart(), `\`${modifier.getText()}\` is not allowed in verified code`);
    const clause = ts.isImportDeclaration(s) ? s.importClause : undefined;
    const bindings = clause?.namedBindings;
    if (clause?.name || (bindings && ts.isNamespaceImport(bindings))) refuse(s.getStart(), "verified code may import only by name (`import { a, type B } from ...`): not a default or namespace import");
    const renamed = bindings && ts.isNamedImports(bindings) && bindings.elements.find((e) => e.propertyName);
    if (renamed) refuse(renamed.getStart(), `\`${renamed.getText()}\`: verified code may not rename what it imports, since the proof reads the name as written`);
    const allowed = ts.isImportDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)
      || (ts.isFunctionDeclaration(s) && !!s.body && !s.asteriskToken)
      || (ts.isVariableStatement(s) && (s.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const);
    if (!allowed) refuse(s.getStart(), "verified code may hold only imports, functions with a body, interfaces, type aliases and const declarations, each exported in its own declaration or not at all");
  }
  const lineComments: [number, number][] = [];
  const seenLead = new Set<number>();
  const seenTrail = new Set<number>();
  const recordComments = (pos: number, leading: boolean) => {
    const seen = leading ? seenLead : seenTrail;
    if (seen.has(pos)) return;
    seen.add(pos);
    const ranges = leading ? ts.getLeadingCommentRanges(code, pos) : ts.getTrailingCommentRanges(code, pos);
    if (ranges) for (const c of ranges) if (c.kind === ts.SyntaxKind.SingleLineCommentTrivia) lineComments.push([c.pos, c.end]);
  };
  const visit = (n: TS.Node) => {
    if (n.kind >= ts.SyntaxKind.FirstJSDocNode && n.kind <= ts.SyntaxKind.LastJSDocNode) return;
    if (ts.isIdentifier(n) && (n.text === "Std" || n.text === "ProofLib")) {
      const declaration = n.parent;
      if ((ts.isVariableDeclaration(declaration) || ts.isParameter(declaration) || ts.isFunctionDeclaration(declaration)
        || ts.isFunctionExpression(declaration) || ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration)
        || ts.isTypeParameterDeclaration(declaration) || ts.isBindingElement(declaration) || ts.isImportSpecifier(declaration)
        || ts.isImportClause(declaration) || ts.isNamespaceImport(declaration)) && declaration.name === n)
        refuse(n.getStart(), `\`${n.text}\` names a Dafny library in the proof; use another name`);
    }
    recordComments(n.pos, true);
    recordComments(n.end, false);
    if (ts.isBlock(n) && n.statements.length === 0) recordComments(n.getStart(sf) + 1, true);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  recordComments(sf.endOfFileToken.pos, true);
  let fallbackCollected = false;
  const collectFallback = () => {
    if (fallbackCollected) return;
    fallbackCollected = true;
    const walkTokens = (n: TS.Node) => {
      if (n.kind >= ts.SyntaxKind.FirstJSDocNode && n.kind <= ts.SyntaxKind.LastJSDocNode) return;
      recordComments(n.pos, true);
      recordComments(n.end, false);
      n.getChildren(sf).forEach(walkTokens);
    };
    walkTokens(sf);
  };
  for (const m of code.matchAll(/\/\/@/g)) {
    const inside = () => lineComments.some(([from, to]) => from <= m.index && m.index < to);
    if (!inside()) {
      collectFallback();
      if (!inside()) refuse(m.index, "`//@` here is not in a `//` comment (it is in a block comment or a string), so it is not an annotation; remove it or make it one");
    }
  }
  return sf;
}

/** Every proof file of the project. */
export const proofFiles = (root: string) => {
  const { spec: specConfig } = loadConfig(root);
  return [specConfig.dir, ...codeDirs(root).map((dir) => `${dir}src`)]
    .flatMap((dir) => filesUnder(root, dir))
    .filter((f) => f.endsWith(".proof.dfy") && !isExcludedSpecPath(f, specConfig));
};

/**
 * Proof files that belong to no unit: a typo, a source file that is no longer proved, or the proof file of a spec that
 * defines nothing, which is `emptySpec`.
 */
export const strayProofFiles = (root: string, units: Unit[], models: Model[]) => {
  const unitProofFiles = new Set(units.map((u) => u.proofFile));
  const modelSourceByProof = new Map<string, string>();
  for (const m of models) {
    const pf = proofFileOf(m);
    if (!modelSourceByProof.has(pf)) modelSourceByProof.set(pf, m.source);
  }
  return proofFiles(root)
    .filter((f) => !unitProofFiles.has(f))
    .map((file) => ({ file, emptySpec: modelSourceByProof.get(file) }));
};
