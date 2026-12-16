import { InstallationChanged } from "./installed.ts";
export function prototypeDetailWritten(value: string): boolean {
  return value.replace(/[\u200b-\u200d\ufeff]/g, "").trim().length > 0;
}

// The spec pipeline and command line, which spec.ts runs. Parsing, review, generation, simulation and proof each have one implementation.
import { channel } from "node:diagnostics_channel";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Model } from "./gen.ts";
import { conformance, resolveExternalDrivers, type Machine, type Simulated } from "./conform.ts";
import { explore } from "./explore.ts";
import { abandonedProof, createBatchAuditor, ensuresOf, LIB_FILE, libraryFor, proofPaths, prove, referencedImports, type Offered, type Proof } from "./prove.ts";
import { activePeerCount, exec, formatStamp, registerActivePeer, startAttached, tryLock } from "./run.ts";
import { cacheDirectory, cargoWorkspaceMemberDirs, loadConfig, OWNER_MANIFEST_FILES, ownerConfigFor, ownerConfigsFor, type ResolvedOwnerConfig, type ResolvedVibestackConfig, type TargetLang } from "./config.ts";
import { GEN_MANIFEST_VERSION, genManifestInputs, sameEntries, sameManifestOutputs, showFast, snapshotGenDir, tryFastCheck, writeCheckManifest, writeGenManifest, type Result } from "./gen-fast.ts";
import { doctor, formatDoctorReport } from "./doctor.ts";
import { cleanCommand, worktreesCommand } from "./worktrees.ts";
import { createNewSpec, launchCreate, launchStudio, parseInitArgs, parseUpgradeArgs, runCiCommand, runConformanceCommand, runExploreCommand, showMisses, startPhaseTimings, USAGE } from "./commands.ts";
import { formatUpgradeResult, initProject, linkAgents, upgradeProject, type InitOptions } from "./upgrade.ts";
import { readSpecs, badSpecName, specFiles, specName, isKind, isStd, located, type Spec } from "./parse.ts";
import { holding, holdingAll, type Held } from "./kinds.ts";
import { citationLookup, pending, pendingKey, pendingContracts, changesLedger, reviewedLock, writeReviewLock, pendingSpecs, moved, showPending, showRecorded, ledgerFile, readReviewLock, writeLedger, type Pending, type Accepted, type ReviewLock } from "./review.ts";
import { dafnyVersion, entry, installedProgram, isUnsure, otherToolBuild, remembered, certifyInstallation, collectGarbage, explainMisses, isActionEntry, openCache, withStableInstallation, type Memory } from "./cache.ts";
import { emitTargetOwners, targetModules, generated, instantiated, keepLast, mirrorGen, publishGen, typecheckAll, unstaged, proofUnits, proofFiles, strayProofFiles } from "./units.ts";
import { simulation, standIn, type Simulation, type Step } from "./simulate.ts";
import { vibestackCommand } from "./skill-links.ts";
import { ensureTargetsLoaded, getTarget, loadTarget, TARGET_LABELS, type BuiltinTargetLang } from "./targets/index.ts";
import type { ReplayRequest, StageOutcome, VerifyRequest } from "./targets/types.ts";
import { runTasks } from "./tasks.ts";
import { checkPolyglotTestFiles, tests } from "./testing/check.ts";
import { sha, digest, indent, citations, packageScripts, readSrc, codeDirs, codeDirOf, owner, ownerFrom, areaDirs, specCompanionPaths, specOwnerPaths, projectRoot, allDone, pool, UNREAD, workspacePackages, fileDigestIfExists, filesUnder, withSpecDir, SIMULATIONS, TRACES, type Citation, type Reported, type SrcFile } from "./util.ts";
import { profile, type TestProfile } from "./testing/profile.ts";
import { readStoryMarkup } from "./qa/markup.ts";
import { attachCitationsToStories, discoverCodeDirs, extractStoriesFromSpecs, storyLinkProblems } from "./qa/stories.ts";
import { notesLine, pendingNotes, PROTOTYPE_NOTES } from "./prototype-notes.ts";

export { readSpecs, parseSpec, expandListHelpers, type Spec, type Rule, type Story } from "./parse.ts";
export { pending, pendingKey, pendingContracts, acceptReviews, acceptContracts, dependencies, type Lock, type Pending } from "./review.ts";
export { generated, typecheckAll, checkVerifiedSource } from "./units.ts";
export { replay, type Step } from "./simulate.ts";
export { danglingCitations } from "./util.ts";
export { scanSpec } from "./scan.ts";

export type { Result };
export const CHECK_STAGES = [
  "model", "always", "sometimes", "replay", "types",
  "proof", "tests", "traces", "verify", "explore", "prototype", "review",
] as const;
export type CheckStage = (typeof CHECK_STAGES)[number];
const CHECK_STAGE_SET = new Set<string>(CHECK_STAGES);

export interface CheckOptions {
  readonly only?: readonly string[];
  readonly skipTests?: boolean;
}

export { parseInitArgs };

class CliUsageError extends Error {}

/** The Node these tools run on: the major release .nvmrc pins, and the root's `engines` floor. */
export const NODE = 26;
/** A held exploration's summary with its count of actions, which a time-bounded run does not repeat, left out. */
const heldExploration = (row: Result) => row.stage === "explore" && row.ok && /^.+?: \d+ actions in /.test(row.summary)
  ? row.summary.replace(/^(.+?: )\d+ actions in /, "$1# actions in ") : undefined;
/**
 * Whether a retried check's row says what the row already shown said. An exploration is bounded by time, not by its
 * actions, so one that holds again agrees with one that held on the same page however many actions each took.
 */
const agrees = (row: Result, shown: Result) => isDeepStrictEqual(row, shown)
  || (heldExploration(row) !== undefined && heldExploration(row) === heldExploration(shown)
    && isDeepStrictEqual({ ...row, summary: "" }, { ...shown, summary: "" }));
export const show = showFast;

/** A ✗ for the notes a person left on a prototype in Studio that no one has applied, one line each, or for a notes file Studio cannot read. */
function notesRow(root: string): Result | undefined {
  const pending = pendingNotes(root);
  const summary = notesLine(root);
  if (!pending || !summary) return undefined;
  return { ok: false, stage: "prototype", summary, detail: "notes" in pending ? pending.notes.join("\n") : "", where: PROTOTYPE_NOTES };
}

/** How a review result that recorded nothing, because a file the check read changed during the run, begins. */
const SOURCES_CHANGED = "sources changed while the check ran";

/** Whether a check's review can be recorded: every stage but review passed, every story has rules and every rule has Quint. */
export const acceptable = (results: Result[]) => results.every((r) => r.ok || r.stage === "review") && !results.some((r) => !r.ok && /story has no rules|not formalized/.test(r.detail));

/** The one most useful thing to do after a check, given what it found, whether the project signs off with `accept`, and whether the check was `--frozen`. */
export function nextStep(
  results: Result[],
  {
    signOff,
    frozen = false,
    partial = false,
    nightly = false,
    checkCmd = "pnpm check",
    acceptCmd = "pnpm accept",
    traceCmd = vibestackCommand("qa trace"),
    targetLabel = "generated TypeScript",
  }: {
    signOff: boolean;
    frozen?: boolean;
    partial?: boolean;
    nightly?: boolean;
    checkCmd?: string;
    acceptCmd?: string;
    traceCmd?: string;
    targetLabel?: string;
  },
): string {
  const first = results.find((r) => !r.ok && r.stage !== "review");
  const about = first?.where ? ` (${first.where})` : "";
  const retry = `${checkCmd}${frozen ? " --frozen" : ""}${nightly ? " --nightly" : ""}`;
  if (first) {
    const nativeProof = /\b(?:kani|verus|halmos|kontrol|slither|aderyn|crosshair|trident|audit|custom verify|verifier|stages\.verify)\b/i.test(first.summary);
    const what: Record<Result["stage"], string> = {
      model: first.summary.startsWith("unknown --only target")
        ? "select a stage or owner listed above and repeat the focused check"
        : /(?:vibestack|package)\.json/.test(first.summary) ? "repair the named configuration entry" : "fix the spec where the model stage points",
      always: "replay the counterexample and correct the offending transition or missing invariant. Preserve the rule and its test",
      sometimes: "inspect the guard, initial state and <param>Values. Supply a valid witness without weakening the goal",
      replay: /missing|not installed|did not confirm|no generated|no Quint observations|replay requires/i.test(first.summary)
        ? "restore the named tool, generated harness or Quint observations and verify the replay actually runs"
        : `compare the ${first.summary.match(/generated (?:Rust|Python|TypeScript)/i)?.[0] ?? targetLabel} result with the original Quint observation. Minimize the failing case, fix the generator or adapter at its source and add a regression test. Leave gen/ untouched`,
      types: "update src/ and test/ to the generated contract. Fix errors in generated code at their source",
      proof: first.summary.includes("no verifier selected")
        ? "configure stages.verify for the intended owner, run the verifier and require a positive proof count"
        : nativeProof
          ? "inspect the native verifier output, repair its setup or reproduce and fix the failing case. Keep the verifier and proof bounds enabled"
          : "use the prove skill to inspect the named obligations and repair the proof or its source. Never run accept unproved for the user",
      tests: /citations?|driver|journey|story/i.test(first.summary)
        ? `run \`${traceCmd}\`, fix the named citation, driver or active test and exercise the real shell`
        : "reproduce the failing test and fix its cause. Preserve the assertions",
      traces: "compare the failing step with the rule and correct the implementation or its specification",
      explore: "replay the failing interaction, fix the page or the incorrect property and preserve the failing case",
      prototype: first.where !== PROTOTYPE_NOTES ? `run \`${traceCmd}\`, repair each named story, Quint, shell and journey link, and keep the prototype and implementation in sync`
        : !prototypeDetailWritten(first.detail) ? `repair ${first.where} as {"v":1,"notes":[…]}, or remove it if it holds no notes still to apply` : "apply each note to the prototype and the spec, then remove it from the file",
      review: "reconcile the named review item",
      skipped: "resolve the missing prerequisite",
    };
    const saved = first.stage === "traces" && first.detail.match(/Saved as (\S+), which/)?.[1];
    const fix = saved
      ? `it saved the counterexample ${saved}. Decide which side is wrong and fix the cause. The next check replays it first`
      : what[first.stage];
    const then = first.stage === "prototype" && first.where === PROTOTYPE_NOTES ? ", then run" : ". Then run";
    return `${first.stage}${about} is the first ✗: ${fix}${then} \`${retry}\` again. Continue until the full check passes or a user decision is required`;
  }
  if (results.every((r) => r.ok)) return partial
    ? `the selected checks passed. Run \`${retry}\` now with all stages, owners and tests before reporting completion`
    : "all green";
  if (!acceptable(results)) return `write the rules and Quint the review items ask for, then run \`${retry}\` again`;
  if (results.some((r) => !r.ok && r.stage === "review" && r.summary.startsWith(SOURCES_CHANGED))) return `a file the check read changed while it ran. Wait for the edit to finish and rerun \`${retry}\``;
  if (partial) return `review is pending. Run \`${retry}\` with all stages, owners and tests before reconciling the changes`;
  if (signOff) return `read each review item and compare prose, Quint and contracts. Run \`${acceptCmd}\` only if every change clearly matches an explicit user request. Otherwise summarize the pending items for the user. Never accept unproved obligations for them. After sign-off run \`${retry}\` again`;
  return frozen ? `inspect the review and run \`${checkCmd}\` without --frozen to record it. Commit the generated spec lock and rerun \`${retry}\`` : `read each review item above, then run \`${retry}\` again to record it`;
}

function nextStepLabelsFor(root: string, config?: ResolvedVibestackConfig): { checkCmd: string; acceptCmd: string; traceCmd: string; targetLabel: string } {
  const hasPackage = fs.existsSync(path.join(root, "package.json"));
  const scripts = config && hasPackage ? packageScripts(root) : {};
  const vendored = fs.existsSync(path.join(root, "vibestack/spec.ts"));
  const command = (name: "check" | "accept" | "qa") => {
    const script = scripts[name]?.trim() ?? "";
    const local = vendored && new RegExp(`^node (?:--max-old-space-size=[1-9][0-9]* )?(?:--import [^ ]+ )?vibestack/spec[.]ts ${name}$`).test(script);
    if (local || new RegExp(`^(?:pnpm (?:exec )?)?(?:spec|vibestack) ${name}$`).test(script)) return `pnpm ${name}`;
    if (vendored) return `node vibestack/spec.ts ${name}`;
    return hasPackage ? vibestackCommand(name) : `vibestack ${name}`;
  };
  const lang = config?.rootOwner.lang;
  const targetLabel = !lang || lang === "vibelang" || lang === "ts" ? "generated TypeScript" : `generated ${targetLabelOf(lang, lang)} code`;
  return { checkCmd: command("check"), acceptCmd: command("accept"), traceCmd: `${command("qa")} trace`, targetLabel };
}

function targetLabelOf(lang: TargetLang, fallback: string): string {
  return getTarget(lang)?.label ?? (Object.hasOwn(TARGET_LABELS, lang) ? TARGET_LABELS[lang as BuiltinTargetLang] : fallback);
}

function activeTargetLangs(ownerConfigs: Iterable<ResolvedOwnerConfig>): TargetLang[] {
  const langs = new Set<TargetLang>();
  for (const ownerCfg of ownerConfigs) {
    for (const lang of ownerCfg.targets) {
      if (lang !== "specs-only") langs.add(lang);
    }
    if (ownerCfg.stages.types === "tsc") langs.add("ts");
    else if (ownerCfg.stages.types === "vibelang") langs.add("vibelang");
  }
  return [...langs];
}

/** Take the project's lock for one check, accept or gen at a time; returns what releases it. A lock left by a process that has ended is taken over. */
function lockProject(root: string, cache = cacheDirectory(root)): () => void {
  const file = path.join(openCache(root, cache), "lock");
  const taken = tryLock(file);
  if (typeof taken === "number") throw new Error(`another check or accept is running in this project (process ${taken}); wait for it to finish and retry the same command. Stale locks are reclaimed automatically. Leave ${path.relative(root, file)} untouched`);
  return taken;
}

/**
 * Each spec's module written to gen/: its model as it is generated, or why it has none, and then its last module stays
 * (units.ts, `keepLast`). The owners' gen/ follows once every module is written (units.ts, `mirrorGen`).
 */
async function* generating(memory: Memory, specs: Spec[], output = memory.root, staged?: Map<string, string>): AsyncGenerator<{ spec: Spec; model: Model; held?: Held; error?: undefined } | { spec: Spec; model?: undefined; held?: undefined; error: Error }> {
  type Generated = { spec: Spec; model: Model; held?: Held; error?: undefined } | { spec: Spec; model?: undefined; held?: undefined; error: Error };
  const models = new Map<string, Model>();
  const rootOwner = ownerConfigFor(output, "");
  const typed = typecheckAll(memory, specs, output, staged);
  const built = new Map<string, Promise<Generated>>();
  for (const spec of specs) {
    const needs = [...spec.imports, ...spec.kinds.map((kind) => kind.module)];
    const depPromises = needs.map((i) => built.get(i)).filter((p): p is NonNullable<typeof p> => p !== undefined);
    const task = (async (): Promise<Generated> => {
      if (depPromises.length) await Promise.all(depPromises);
      const missing = needs.find((i) => !models.has(i));
      if (missing) return { spec, error: new Error(`it imports ${missing}, which is not a valid model`) };
      return typed.get(spec.name)!.then((ir) => ({ spec, model: generated(output, spec, ir, models, staged, rootOwner) })).catch((error: Error) => ({ spec, error }));
    })();
    void task.catch(() => {});
    built.set(spec.name, task);
  }
  // A spec that holds instances is valid once each meets its kind's rules (kinds.ts): on its own, and then beside
  // every other instance of the project, which is known only when every such spec has been read.
  const kinds = async () => new Map((await Promise.all(specs.filter(isKind).map((spec) => built.get(spec.name)!))).flatMap((done) => (done.model?.kind ? [[done.spec.name, done.model.kind] as const] : [])));
  const held = new Map(specs.filter((spec) => spec.instances.length).map((spec) => [spec.name, built.get(spec.name)!.then(async (done) =>
    (done.model ? holding(memory, spec, specs, done.model, await kinds()).catch((error: Error) => error) : undefined))] as const));
  const across = Promise.all(held.values()).then((all) => holdingAll(memory, specs, all.filter((h): h is Held => !!h && !(h instanceof Error))));
  const finished = new Map(specs.map((spec) => [spec.name, built.get(spec.name)!.then(async (done): Promise<Generated> => {
    const mine = await held.get(spec.name);
    if (!done.model || !mine) return done;
    const error = mine instanceof Error ? mine : await across.then((found) => (found.has(spec.name) ? new Error(found.get(spec.name)!.join("\n")) : undefined), (failed: Error) => failed);
    if (!error && !(mine instanceof Error)) return { spec, model: instantiated(output, spec, done.model, mine, staged, rootOwner), held: mine };
    if (staged) unstaged(output, spec.name, staged);
    return { spec, error: error ?? new Error("its instances could not be checked") };
  }).then((done) => {
    if ("error" in done && done.error && !staged) keepLast(output, spec.name);
    return done;
  })] as const));
  for (const task of finished.values()) void task.catch(() => {});
  try {
    for (const spec of specs) yield await finished.get(spec.name)!;
  } finally {
    // A caller that stops early must not restore gen/ while a typecheck still writes into it.
    await Promise.allSettled(typed.values());
  }
}

const canSimulate = (model: Model) => !!model.stateType || !!model.laws.length || !!model.evals.length;

/** What a valid model holds, for its line of the report: a kind's types and rules, or how many of each role a spec defines. */
function modelled(spec: Spec, model: Model): string {
  if (model.kind) return `a kind: ${model.kind.types.join(", ") || "no type"}, ${model.kind.rules.length} rule(s) for its instances`;
  const parts = [[model.transitions.length, "transitions"], [model.always.length, "always"], [model.steps.length, "step"], [model.leadsTo.length, "leadsTo"], [model.sometimes.length, "sometimes"], [model.laws.length, "laws"], [spec.instances.length, "instances"], [model.opaques.length, "opaque"]];
  return parts.filter(([n]) => n).map((p) => p.join(" ")).join(", ") || "definitions only";
}

/** Warm the normal simulation actions for these module names in a disposable project, using a snapshot from readSpecs. */
export async function precomputeSimulations(root: string, specs: Spec[], targets: readonly string[]): Promise<Result[]> {
  return (await precomputedSimulations(root, specs, targets)).results;
}

interface SimulationPreparation { results: Result[]; seedDirectory?: string; partialDirectory?: string }
interface CapturedSimulation { complete: boolean; receipts: Map<string, Uint8Array> }

/** Prepare the selected simulations and capture certified receipts for a trusted runner. */
export async function prepareSimulationReceipts(root: string, specs: Spec[], targets: readonly string[], seedParent: string): Promise<SimulationPreparation> {
  const { results, captured } = await precomputedSimulations(root, specs, targets, true);
  if (!captured?.receipts.size) return { results };
  const directory = writeSimulationSeed(seedParent, captured.receipts);
  return captured.complete ? { results, seedDirectory: directory } : { results, partialDirectory: directory };
}

function writeSimulationSeed(parent: string, receipts: ReadonlyMap<string, Uint8Array>): string {
  const owned = fs.mkdtempSync(path.join(path.resolve(parent), "simulation-receipts-"));
  const writing = path.join(owned, "writing");
  const seed = path.join(owned, "seed");
  try {
    fs.mkdirSync(writing);
    for (const [name, bytes] of receipts) fs.writeFileSync(path.join(writing, name), bytes, { flag: "wx" });
    fs.renameSync(writing, seed);
    return seed;
  } catch (error) {
    fs.rmSync(owned, { recursive: true, force: true });
    throw error;
  }
}

function selectSpecsWithImports(specs: readonly Spec[], targets: readonly string[]): { requested: Set<string>; selected: Map<string, Spec> } {
  const requested = new Set(targets);
  const byName = new Map(specs.map((spec) => [spec.name, spec]));
  const selected = new Map<string, Spec>();
  const include = (name: string) => {
    if (selected.has(name)) return;
    const spec = byName.get(name);
    if (!spec) throw new Error(`no spec has the module name "${name}"`);
    for (const imported of [...spec.imports, ...spec.kinds.map((kind) => kind.module)]) include(imported);
    selected.set(name, spec);
  };
  for (const name of requested) include(name);
  return { requested, selected };
}

async function withSelectedSpecs<T>(
  root: string,
  specs: readonly Spec[],
  targets: readonly string[],
  empty: T,
  work: (requested: Set<string>, selected: Map<string, Spec>) => Promise<T>,
): Promise<T> {
  const { requested, selected } = selectSpecsWithImports(specs, targets);
  if (!requested.size) return empty;
  const release = lockProject(root);
  try {
    return await withStableInstallation(() => work(requested, selected));
  } finally {
    release();
  }
}

function nativeReplayOwners(root: string, specs: readonly Spec[], configs: ReadonlyMap<string, ResolvedOwnerConfig>): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  const native = new Map([...configs].filter(([, cfg]) => cfg.targets.some((lang) => lang === "rust" || lang === "python")));
  for (const [dir, names] of targetModules(root, specs, native)) {
    for (const name of names) {
      const list = owners.get(name) ?? [];
      list.push(dir);
      owners.set(name, list);
    }
  }
  return owners;
}

async function precomputedSimulations(root: string, specs: Spec[], targets: readonly string[], capture = false): Promise<{ results: Result[]; captured?: CapturedSimulation }> {
  return withSelectedSpecs(root, specs, targets, { results: [] }, async (requested, selected) => {
    const memory: Memory = { root, fresh: false, used: new Set() };
    const receipts = capture ? { typechecks: new Map<string, Uint8Array>(), simulations: new Map<string, Uint8Array>() } : undefined;
    const generation: Memory = receipts ? { ...memory, captureReceipt: ({ name, bytes }) => {
      if (isActionEntry(name)) receipts.typechecks.set(name, bytes);
    } } : memory;
    const simulators: Memory = receipts ? { ...memory, captureReceipt: ({ name, bytes }) => {
      if (name.startsWith("simulate-")) receipts.simulations.set(name, bytes);
    } } : memory;
    const loaded = fs.mkdtempSync(path.join(cacheDirectory(root), "precompute-"));
    const started = new Map<string, Promise<Simulation>>();
    const replayOwners = nativeReplayOwners(root, specs, ownerConfigsFor(root, codeDirs(root)));
    const { seed } = profile("normal");
    try {
      fs.writeFileSync(path.join(loaded, "package.json"), '{"type":"module"}\n');
      for await (const { spec, model, error } of generating(generation, [...selected.values()], root, new Map())) {
        if (!model) throw error;
        const file = path.join(loaded, `${spec.name}.ts`);
        fs.writeFileSync(file, model.ts);
        if (!requested.has(spec.name) || !canSimulate(model)) continue;
        const domain = await import(pathToFileURL(file).href);
        const result = simulation(simulators, spec, specs, model, domain, seed, replayOwners.has(spec.name)).then(({ said }) => ({ said }));
        void result.catch(() => {});
        started.set(spec.name, result);
      }
      const simulations = await allDone([...requested].map((name) => started.get(name)).filter((result) => result !== undefined));
      certifyInstallation();
      const results = simulations.flatMap(({ said }) => said);
      if (!receipts) return { results };
      const complete = receipts.typechecks.size === selected.size && receipts.simulations.size === started.size && results.every((row) => row.ok);
      return { results, captured: { complete, receipts: new Map([...receipts.typechecks, ...receipts.simulations]) } };
    } finally {
      await Promise.allSettled(started.values());
      fs.rmSync(loaded, { recursive: true, force: true });
    }
  });
}

// One sequence even when an application loads more than one copy of the tools.
const CHECK_RUN = Symbol.for("vibestack.checkRun");
const checkRuns = globalThis as typeof globalThis & { [CHECK_RUN]?: number };

/**
 * Run every check, cheapest first, and return what each found and the next
 * thing to do; `log` hears of each result as it arrives. Stages after a broken
 * model are skipped, and said to be, because their failures would only restate
 * the first one. `accept` is "reviews" to record reconciled stories, rules and
 * contracts, or "unproved" to record the obligations that are simulated but not
 * proved. Either way it reads the same remembered results a check does: every
 * entry is keyed by the tools and all the inputs it was computed from, so only
 * what changed since the last check or accept runs again. Where the project's
 * `signOff` is false, every check records the review as "reviews" does, once
 * every other stage passes, unless `accept` is "frozen": that check, the one CI
 * runs, records nothing and fails wherever it would have changed the ledger.
 * Only one check or accept runs in a project at a time; another is refused.
 */
/** Prepare the selected proofs and capture certified receipts for a trusted runner. */
export async function prepareProofReceipts(root: string, specs: Spec[], targets: readonly string[], seedParent: string): Promise<SimulationPreparation> {
  return withSelectedSpecs(root, specs, targets, { results: [] }, async (_requested, selected) => {
    const captured = new Map<string, Uint8Array>();
    const memory: Memory = {
      root,
      fresh: false,
      used: new Set(),
      captureReceipt: ({ name, bytes }) => {
        if (name.startsWith("prove-") || isActionEntry(name)) captured.set(name, bytes);
      },
    };
    const models: Model[] = [];
    for await (const { model, error } of generating(memory, [...selected.values()], root, new Map())) {
      if (!model) throw error;
      if (!model.kind) models.push(model);
    }
    const targetModels = models.filter((model) => selected.has(model.name));
    const lock = readReviewLock(root);
    const proofs = await proofStage(root, memory, [...selected.values()], targetModels, [], lock.unproved, "frozen", new AbortController().signal, undefined, undefined, "shard");
    certifyInstallation();
    if (!captured.size) return { results: proofs.results };
    const directory = writeSimulationSeed(seedParent, captured);
    const complete = proofs.results.every((row) => row.ok);
    return complete ? { results: proofs.results, seedDirectory: directory } : { results: proofs.results, partialDirectory: directory };
  });
}

export async function check(
  root: string,
  accept: false | "frozen" | "reviews" | "unproved" = false,
  log?: (result: Result) => void,
  mode: TestProfile = "normal",
  options?: CheckOptions,
): Promise<{ ok: boolean; results: Result[]; next: string; wrote: Map<string, string> }> {
  // The tests stage names the project that is checking: checking it again from its tests, or from an owner's, which are
  // below it, would wait on its lock or rewrite the gen/ those tests read.
  const fromTests = process.env.SPEC_TESTS ? path.relative(process.env.SPEC_TESTS, fs.realpathSync(root)) : undefined;
  if (fromTests !== undefined && fromTests.split(path.sep)[0] !== ".." && !path.isAbsolute(fromTests)) throw new Error("a test script cannot run spec check or accept: the check already runs the tests");
  const skipTests = options?.skipTests === true;
  const wrote = new Map<string, string>();
  const hasOnly = Boolean(options?.only?.length);
  if ((skipTests || hasOnly) && (accept === "reviews" || accept === "unproved")) {
    throw new Error("A partial check cannot accept reviews or proof exceptions. Run the full check first.");
  }
  if (accept === false && mode === "normal" && !skipTests && !hasOnly && !checkPhases.hasSubscribers) {
    const fastHit = tryFastCheck(root);
    if (fastHit) {
      const waiting = notesRow(root);
      const results = waiting ? [...fastHit.results, waiting] : fastHit.results;
      for (const r of results) log?.(r);
      return waiting ? { ok: false, results, next: nextStep(results, { signOff: true, ...nextStepLabelsFor(root) }), wrote } : { ok: true, results, next: fastHit.next, wrote };
    }
  }
  let cache: string;
  let loadedConfig: ResolvedVibestackConfig;
  let signOff: boolean;
  try {
    cache = cacheDirectory(root);
    loadedConfig = loadConfig(root);
    signOff = loadedConfig.signOff;
  } catch (error) {
    const result: Result = { ok: false, stage: "model", summary: error instanceof Error ? error.message : String(error), detail: "" };
    const results = [result];
    log?.(result);
    return { ok: false, results, next: nextStep(results, { signOff: true, frozen: accept === "frozen", nightly: mode === "nightly", ...nextStepLabelsFor(root) }), wrote };
  }
  const stepLabels = nextStepLabelsFor(root, loadedConfig);
  const release = lockProject(root, cache);
  const phases = observePhases(root);
  // A retry must reproduce every row already streamed before it can report another.
  const reported: Result[] = [];
  const attempt = async () => {
    const checkStartedAtMs = Date.now();
    // Separate module instances in this process, with repeatable paths for Node's on-disk compile cache across processes.
    const run = (checkRuns[CHECK_RUN] ?? 0) + 1;
    checkRuns[CHECK_RUN] = run;
    const loaded = path.join(cache, `run-${run}`);
    const results: Result[] = [];
    let diverged = false;
    const report = (result: Result) => {
      const shown = reported[results.length];
      if (shown) diverged ||= !agrees(result, shown);
      else if (!diverged && log) {
        reported.push(result);
        log(result);
      }
      results.push(shown ?? result);
    };
    const confirmReported = () => {
      if (diverged || results.length < reported.length) throw new InstallationChanged();
    };
    try {
      installedProgram(root, "quint");
      fs.rmSync(loaded, { recursive: true, force: true });
      fs.mkdirSync(loaded, { recursive: true });
      const manifestMeta = await checkLocked(root, accept, loaded, report, mode, wrote, confirmReported, phases?.start, options);
      confirmReported();
      const ok = results.every((r) => r.ok);
      const next = nextStep(results, { signOff, frozen: accept === "frozen", partial: skipTests || hasOnly, nightly: mode === "nightly", ...stepLabels });
      if (ok && manifestMeta && !skipTests && !hasOnly && (accept === false || accept === "frozen") && mode === "normal" && !wrote.size && !isUnsure()) {
        writeCheckManifest(root, manifestMeta.dirs, manifestMeta.specConfig, manifestMeta.workspaceDepDirs, results, next, checkStartedAtMs, manifestMeta.extraObservedFiles, manifestMeta.includeExplore, accept === "frozen");
      }
      return { ok, results, next, wrote };
    } finally {
      phases?.finish();
      fs.rmSync(loaded, { recursive: true, force: true });
    }
  };
  const leavePeer = registerActivePeer();
  try {
    return await withStableInstallation(attempt);
  } finally {
    leavePeer();
    release();
  }
}

/**
 * The proof stage, run while the simulations and the typechecks do: what it reports, in order, and the proposed ledger if it passes.
 * gen/proof is its own (units.ts, `mirrorGen`): a unit's directory begins the stage without the directories an earlier
 * check's tools ran in, and ends it with its final Dafny and the lemmas left to prove, written only where they changed.
 */
async function proofStage(root: string, memory: Memory, specs: Spec[], models: Model[], srcFiles: SrcFile[], accepted: Record<string, Accepted | undefined>, accept: false | "frozen" | "reviews" | "unproved", stopped: AbortSignal, preReadProofs?: ReadonlyMap<string, string>, specDir = loadConfig(root).spec.dir, scope: "project" | "shard" = "project"): Promise<{ results: Result[]; ledger?: Record<string, Accepted> }> {
  const results: Result[] = [];
  const said = (ok: boolean, summary: string, detail = "", where?: string, rules: Result["rules"] = []) =>
    results.push({ ok, stage: "proof", summary, detail, ...(where ? { where } : {}), ...(rules.length ? { rules } : {}) });
  if (stopped.aborted) return { results };
  const proofMemory: Memory = { ...memory, actionSignal: stopped };
  try {
    const ledger: Record<string, Accepted> = {};
    const units = proofUnits(root, models, srcFiles);
    for (const { file, emptySpec } of strayProofFiles(root, units, models, scope))
      said(false, emptySpec ? `${file} has nothing to prove: ${emptySpec} defines no type or value; delete the proof file, or write in ${emptySpec} the rules it proves`
        : `${file} belongs to no proof unit: ${specDir}/<name>.proof.dfy belongs to ${specDir}/<name>.md, and src/<path>.proof.dfy to src/<path>.ts if that file contains //@, or src/<path>.py.proof.dfy to src/<path>.py with #@ contracts`, "", file);
    const dafnyProblem = units.length > 0 && (await dafnyVersion()).problem;
    if (dafnyProblem) throw new Error(dafnyProblem);
    const lib = fs.readFileSync(LIB_FILE, "utf8");
    const writeIfChanged = (file: string, text: string) => {
      let existing: string | undefined;
      try { existing = fs.readFileSync(file, "utf8"); } catch { existing = undefined; }
      if (existing !== text) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
      }
    };
    type ProofSummary = {
      total: number;
      unproved: string[];
      exhausted: string[];
      resting: Record<string, string>;
      errors: string[];
      hasScaffold: boolean;
      ensuresByDef: Map<string, string[]>;
    };
    const referencedDefsByUnit = new Map<string, Set<string>>();
    const proofTexts = new Map<string, string | undefined>();
    const usedImportsByUnit = new Map<string, ReturnType<typeof referencedImports<{ fn: string; def: string; from: string }>>>();
    for (const u of units) {
      const proofText = preReadProofs && !isStd(u.proofFile)
        ? preReadProofs.get(u.proofFile)
        : (() => {
          const proofPath = located(root, u.proofFile);
          return fs.existsSync(proofPath) ? fs.readFileSync(proofPath, "utf8") : undefined;
        })();
      proofTexts.set(u.unit, proofText);
      const usedImports = referencedImports(proofText, u.imports.lemmas);
      usedImportsByUnit.set(u.unit, usedImports);
      for (const { def, from } of usedImports) {
        let set = referencedDefsByUnit.get(from);
        if (!set) referencedDefsByUnit.set(from, set = new Set());
        set.add(def);
      }
    }
    const proved = new Map<string, ProofSummary>();
    const unitMeanings = new Map<string, string>();
    // Units are proved at the same time and reported in order. One with a proof file is offered the clauses of each
    // `_ensures` lemma of the units it imports that its proof file references and that those units proved in this run.
    // While one of them is still being proved, it is proved meanwhile with all of them offered, and keeps that result
    // only if they proved them all; otherwise it is proved again with the clauses they did prove.
    const running = new Map<string, Promise<ProofSummary | undefined>>();
    const remembering = new Map<string, Promise<boolean>>();
    const batchAuditor = createBatchAuditor();
    let runningProofs = 0;
    const dafnyCores = () => Math.min(4, Math.max(1, Math.floor(os.availableParallelism() / Math.max(1, runningProofs))));
    for (const u of units) {
      const proofText = proofTexts.get(u.unit);
      const usedImports = usedImportsByUnit.get(u.unit)!;
      const meaning = u.meaning;
      unitMeanings.set(u.unit, sha(meaning, proofText ?? "").slice(0, 12));
      const usedLibrary = proofText === undefined ? "" : libraryFor(lib, proofText) ?? "";
      const cacheUnit = {
        unit: u.unit,
        src: u.src,
        proofFile: u.proofFile,
        ...(usedImports.length ? { imports: { text: u.imports.text, lemmas: u.imports.lemmas } } : {}),
        rests: u.rests,
        externs: u.externs,
        assumed: u.assumed,
        meaning,
        ...(u.requires !== undefined ? { requires: u.requires } : {}),
        ...(u.transitions !== undefined ? { transitions: u.transitions } : {}),
      };
      const cacheUnitJson = JSON.stringify(cacheUnit);
      let recalled!: (hit: boolean) => void;
      remembering.set(u.unit, new Promise((settle) => { recalled = settle; }));
      const proving = (axioms: Offered[], discarded?: () => boolean, signal: AbortSignal = stopped) => remembered<Proof | typeof abandonedProof>({ ...proofMemory, actionSignal: signal }, entry(root, "prove", u.unit, { unit: cacheUnitJson, proof: proofText ?? "", library: usedLibrary, axioms: JSON.stringify(axioms) }),
        async (memory) => {
          recalled(false);
          if (signal.aborted) return abandonedProof;
          runningProofs++;
          try {
            return await prove(memory, u, { proof: proofText === undefined ? undefined : { file: u.proofFile, text: proofText }, lib, axioms }, () => signal.aborted || !!discarded?.(), dafnyCores, batchAuditor);
          } finally {
            runningProofs = Math.max(0, runningProofs - 1);
          }
        }, (p) => !signal.aborted && p !== abandonedProof && !p.errors.length);
      running.set(u.unit, (async () => {
        const imports = usedImports;
        const offered = imports.map(({ fn }) => ({ fn }));
        const settled = (await Promise.all(imports.map(({ from }) => remembering.get(from) ?? Promise.resolve(false)))).every(Boolean);
        let discarded = false;
        const speculative = settled ? undefined : new AbortController();
        const onStop = speculative ? () => speculative.abort() : undefined;
        if (onStop) stopped.addEventListener("abort", onStop, { once: true });
        if (speculative && stopped.aborted) speculative.abort();
        const discardSpeculative = () => {
          discarded = true;
          speculative?.abort();
        };
        try {
          const first = settled ? undefined : proving(offered, () => discarded, speculative!.signal);
          // A clause of an imported lemma is offered only if its own unit proved it, in this run; none of them is if
          // one of the lemma's failures is not one of its clauses. A lemma its unit does not generate has none.
          const resolving = Promise.all(imports.map(async ({ fn, def, from }) => {
            const p = await running.get(from)?.catch(() => undefined);
            if (!p || p.errors.length) {
              discardSpeculative();
              return undefined;
            }
            const clauses = (p.ensuresByDef.get(def) ?? []).map((c) => `${def}: ${c}`);
            const failed = p.unproved.filter((x) => x.startsWith(`${def}: `));
            const known = failed.every((x) => clauses.includes(x));
            const clausesProved = clauses.map((c) => known && !failed.includes(c));
            if (clausesProved.includes(false)) discardSpeculative();
            return { fn, proved: clausesProved };
          }));
          await Promise.allSettled(first ? [first, resolving] : [resolving]);
          if (stopped.aborted) return;
          const resolved = await resolving;
          const proof = discarded ? await proving(resolved.filter((r): r is Required<Offered> => !!r?.proved.length))
            : await (first ?? proving(offered));
          if (stopped.aborted) return;
          if (proof === abandonedProof) throw new Error(`the selected proof of ${u.unit} was abandoned`);
          if (scope === "project") {
            const { log: logFile, dfy, scaffold } = proofPaths(u.unit);
            writeIfChanged(path.join(root, logFile), proof.log);
            if (proof.dfy) writeIfChanged(path.join(root, dfy), proof.dfy);
            const absScaffold = path.join(root, scaffold);
            if (proof.scaffold) writeIfChanged(absScaffold, proof.scaffold);
            else if (fs.existsSync(absScaffold)) fs.rmSync(absScaffold, { force: true });
          }
          const ensuresByDef = new Map<string, string[]>();
          const neededDefs = referencedDefsByUnit.get(u.unit);
          if (neededDefs && proof.dfy) {
            for (const def of neededDefs) ensuresByDef.set(def, ensuresOf(proof.dfy, `${def}_ensures`));
          }
          const summary: ProofSummary = {
            total: proof.total,
            unproved: proof.unproved,
            exhausted: proof.exhausted,
            resting: proof.resting,
            errors: proof.errors,
            hasScaffold: !!proof.scaffold,
            ensuresByDef,
          };
          proved.set(u.unit, summary);
          return summary;
        } finally {
          if (onStop) stopped.removeEventListener("abort", onStop);
        }
      })().finally(() => { recalled(true); }));
    }
    // Every unit finishes, whatever another one does, before anything is reported.
    await allDone(units.map((u) => running.get(u.unit)!));
    if (stopped.aborted) return { results };
    const proofRoot = path.join(root, "gen/proof");
    const keptProofFiles = new Set<string>();
    const keptProofDirs = new Set<string>([path.join(proofRoot, ".shared")]);
    const specsByUnit = new Map(specs.map((s) => [`${s.name}.ts`, s]));
    for (const u of units) {
      const proof = proved.get(u.unit)!;
      const { dir: unitDir, log: logFile, dfy, scaffold } = proofPaths(u.unit);
      // The final Dafny stays on disk even when the result was remembered, so that it can be read.
      const absDir = path.join(root, unitDir);
      const absLog = path.join(root, logFile);
      const dfyFile = path.join(root, dfy);
      const absScaffold = path.join(root, scaffold);
      keptProofDirs.add(absDir);
      keptProofFiles.add(absLog);
      keptProofFiles.add(dfyFile);
      if (proof.hasScaffold) keptProofFiles.add(absScaffold);
      // What was accepted is tied to the Quint and the proof file it was accepted for, as the proof's cache entry is.
      const meaning = unitMeanings.get(u.unit)!;
      const was = accepted[u.unit];
      const valid = !u.src && was?.text === meaning ? was.unproved : [];
      const outdated = was && was.text !== meaning ? `; the ${was.unproved.length} accepted earlier were accepted for another text of this unit or its proof file, and no longer count` : "";
      const fresh = proof.unproved.filter((x) => !valid.includes(x));
      const retained = accept === "unproved" ? proof.unproved : valid.filter((x) => proof.unproved.includes(x));
      if (!u.src && retained.length) ledger[u.unit] = { text: meaning, unproved: retained };
      const start = proof.hasScaffold ? `\n      their lemmas without a body yet, each with one to start from: ${scaffold}` : "";
      /** The rules the obligations name: the transition or law each is of, and every definition its clause mentions. */
      const named = (xs: string[]) => {
        const spec = specsByUnit.get(u.unit);
        const words = new Set(xs.join(" ").match(/[A-Za-z_]\w*/g));
        return spec?.rules.filter((r) => r.defs.some((d) => words.has(d))).map((r) => ({ file: spec.file, key: r.key }));
      };
      const listed = (xs: string[]) => indent(xs.map((x) => x + (proof.exhausted.includes(x) ? "   [the prover ran out of resources]" : "") + (proof.resting[x] ? `   [rests on ${proof.resting[x]}]` : "")).join("\n"));
      // Hand-written code proved against a module that is only partly proved rests on what is not.
      const assumed = u.rests.flatMap((r) => (proved.get(r)?.unproved.length ? [`${proved.get(r)!.unproved.length} of ${r}`] : []));
      const assuming = (assumed.length ? `, assuming the obligations that are simulated only (${assumed.join(", ")})` : "")
        // A precondition is assumed by the proof and checked by no one: callers outside verified code must meet it.
        + (u.requires ? `, under ${u.requires} ${u.unit.endsWith(".py") ? "#@" : "//@"} requires that its unverified callers must meet` : "");
      if (proof.errors.length) {
        said(false, `${u.unit}: Dafny could not check it (full output in ${logFile}, final Dafny in ${dfy})`, indent(proof.errors.join("\n")), u.unit);
      } else if (u.src && proof.unproved.length) {
        said(false, `${u.unit}: ${proof.unproved.length} of ${proof.total} obligations not proved. Hand-written code is not simulated, so they must be proved in ${u.proofFile}. Full output in ${logFile}, final Dafny in ${dfy}`, listed(proof.unproved) + start, u.unit);
      } else if (fresh.length && accept !== "unproved") {
        const { acceptCmd } = nextStepLabelsFor(root, loadConfig(root));
        said(false, `${u.unit}: ${fresh.length} of ${proof.total} obligations not proved${outdated}. Prove them in ${u.proofFile}, or add the rule that makes them provable; if simulation is enough for them, that is the user's decision (\`${acceptCmd} unproved\`). Full output in ${logFile}, final Dafny in ${dfy}`, listed(fresh) + start, u.unit, named(fresh));
      } else {
        said(true, `${u.unit}: ${proof.unproved.length ? `${proof.total} obligations, of which ${proof.unproved.length} are simulated only (accepted) and the rest proved` : `all ${proof.total} obligations proved`} for all states and inputs${assuming}`, [
            ...(proof.unproved.length ? [`    simulated only, accepted in spec/lock.json:\n${listed(proof.unproved)}`] : []),
            ...(assumed.length ? [`    assumed from the module it is proved against, simulated only there:\n${indent(u.rests.flatMap((name) => (proved.get(name)?.unproved ?? []).map((clause) => `${name}: ${clause}`)).join("\n"))}`] : []),
          ].join("\n"), u.unit);
      }
    }
    if (scope === "project" && fs.existsSync(proofRoot)) {
      if (!units.length) fs.rmSync(proofRoot, { recursive: true, force: true });
      else {
        for (const item of fs.readdirSync(proofRoot, { withFileTypes: true })) {
          const full = path.join(proofRoot, item.name);
          if (item.isDirectory()) {
            if (!keptProofDirs.has(full)) fs.rmSync(full, { recursive: true, force: true });
          } else if (!keptProofFiles.has(full)) {
            fs.rmSync(full, { force: true });
          }
        }
      }
    }
    return { results, ...(results.every((r) => r.ok) ? { ledger } : {}) };
  } catch (e) {
    if (e instanceof InstallationChanged) throw e;
    if (!stopped.aborted) said(false, (e as Error).message);
    return { results };
  }
}

const TEST_PACKAGE_BYTES = 5 * 1024 ** 3;

type CheckPhase = "generation" | "simulation" | "types" | "proof" | "tests" | "traces" | "explore" | "review";
type EndPhase = (at?: number) => void;
type StartPhase = (phase: CheckPhase) => EndPhase;
const checkPhases = channel("vibestack:check:phase");

function observePhases(root: string): { start: StartPhase; finish: () => void } | undefined {
  if (!checkPhases.hasSubscribers) return;
  const started = performance.now();
  const checkStartedAt = performance.timeOrigin + started;
  const open = new Set<EndPhase>();
  return {
    start(phase) {
      const publish = (event: "start" | "end", at: number) => checkPhases.publish({ root, checkStartedAt, phase, event, elapsedMs: at - started });
      const end = (at = performance.now()) => {
        if (open.delete(end)) publish("end", at);
      };
      open.add(end);
      publish("start", performance.now());
      return end;
    },
    finish: () => { for (const end of open) end(); },
  };
}

const POLYGLOT_SRC_EXT = /\.(?:[mc]?ts|tsx|[mc]?jsx?|vibex?|rs|py|sol|swift|kt)$/;
const NON_TS_SRC_EXT = /\.(?:rs|py|sol|swift|kt)$/;

function srcStampEntries(root: string, scanDirs: readonly string[]): [string, string][] {
  return scanDirs
    .flatMap((dir) => filesUnder(root, `${dir}src`))
    .filter((f) => POLYGLOT_SRC_EXT.test(f) && !/\.d\.vibex?\.ts$/.test(f))
    .map((f): [string, string] => {
      const stat = fs.statSync(path.join(root, f), { bigint: true, throwIfNoEntry: false });
      return [f, stat ? formatStamp(stat) : ""];
    });
}

function readGeneratedModuleText(root: string, name: string, staged: ReadonlyMap<string, string>): string | undefined {
  const genFile = path.join(root, "gen", `${name}.ts`);
  const fromStaged = staged.get(genFile);
  if (fromStaged !== undefined) return fromStaged;
  const oracleFile = path.join(cacheDirectory(root), "oracle", `${name}.ts`);
  if (fs.existsSync(oracleFile)) return fs.readFileSync(oracleFile, "utf8");
  if (fs.existsSync(genFile)) return fs.readFileSync(genFile, "utf8");
  return undefined;
}

function createDomainLoader(root: string, loaded: string, specsByName: ReadonlyMap<string, Spec>, staged: ReadonlyMap<string, string>) {
  let ready = false;
  const written = new Set<string>();
  const modules = new Map<string, Promise<any>>();
  const ensureFiles = (name: string) => {
    if (written.has(name)) return;
    written.add(name);
    if (!ready) {
      fs.mkdirSync(loaded, { recursive: true });
      const oraclePkg = path.join(cacheDirectory(root), "oracle", "package.json");
      const pkgText = staged.get(path.join(root, "gen", "package.json"))
        ?? (fs.existsSync(oraclePkg) ? fs.readFileSync(oraclePkg, "utf8") : '{"type":"module"}\n');
      fs.writeFileSync(path.join(loaded, "package.json"), pkgText);
      ready = true;
    }
    const spec = specsByName.get(name);
    if (spec) for (const dep of spec.imports) ensureFiles(dep);
    const dst = path.join(loaded, `${name}.ts`);
    const text = readGeneratedModuleText(root, name, staged);
    if (text === undefined) throw new Error(`missing generated module ${name}.ts`);
    fs.writeFileSync(dst, text);
  };
  return (name: string): Promise<any> => {
    let pending = modules.get(name);
    if (!pending) {
      ensureFiles(name);
      pending = import(pathToFileURL(path.join(loaded, `${name}.ts`)).href);
      modules.set(name, pending);
    }
    return pending;
  };
}

interface GuardSnapshot {
  specConfigKey: string;
  specDigests: [string, string][];
  proofDigests: [string, string][];
  srcStamps: [string, string][];
}

function takeGuardSnapshot(root: string, config: ReturnType<typeof loadConfig>, dirs: readonly string[], proofTextsRead: ReadonlyMap<string, string>, projectSpecFiles: readonly string[]): GuardSnapshot {
  return {
    specConfigKey: JSON.stringify(config.spec),
    specDigests: projectSpecFiles.map((file): [string, string] => [file, fileDigestIfExists(path.join(root, file))]),
    proofDigests: [...proofTextsRead].map(([file, text]): [string, string] => [file, digest(text)]),
    srcStamps: srcStampEntries(root, dirs),
  };
}

function sourcesChanged(root: string, snap: GuardSnapshot, srcFiles: readonly SrcFile[]): boolean {
  const specsChanged = JSON.stringify(loadConfig(root).spec) !== snap.specConfigKey
    || !sameEntries(snap.specDigests, specFiles(root).sort().map((file): [string, string] => [file, fileDigestIfExists(path.join(root, file))]));
  const proofsChanged = !sameEntries(snap.proofDigests, proofFiles(root).map((file): [string, string] => [file, fileDigestIfExists(path.join(root, file))]));
  const afterDirs = codeDirs(root);
  const afterStamps = srcStampEntries(root, afterDirs);
  const nonTsChanged = !sameEntries(
    snap.srcStamps.filter(([f]) => NON_TS_SRC_EXT.test(f)),
    afterStamps.filter(([f]) => NON_TS_SRC_EXT.test(f)),
  );
  const srcChanged = nonTsChanged || (!sameEntries(snap.srcStamps, afterStamps) && !isDeepStrictEqual(readSrc(root), srcFiles));
  return specsChanged || srcChanged || proofsChanged;
}

/** What a recording check would change in the ledger on disk, which `check --frozen` refuses: the entries that differ, or undefined when it would write nothing. */
function ledgerDrift(root: string, next: ReviewLock, lock: ReviewLock): string | undefined {
  if (!changesLedger(root, next)) return undefined;
  const differs = (now: Record<string, unknown>, was: Record<string, unknown>) =>
    [...new Set([...Object.keys(now), ...Object.keys(was)])].filter((key) => JSON.stringify(now[key]) !== JSON.stringify(was[key]));
  const entries = [...differs(next.specs, lock.specs), ...differs(next.contracts, lock.contracts), ...differs(next.unproved, lock.unproved)];
  return entries.length ? entries.join("\n") : "the file is missing or laid out otherwise";
}

interface CheckManifestMeta {
  dirs: string[];
  specConfig: ResolvedVibestackConfig["spec"];
  workspaceDepDirs: string[];
  extraObservedFiles: string[];
  includeExplore: boolean;
}

async function verifyDefinitionsLoad(memory: Memory, root: string, name: string, specsByName: ReadonlyMap<string, Spec>, staged: ReadonlyMap<string, string>, loadDomain: (name: string) => Promise<any>) {
  const closure: string[] = [];
  const seen = new Set<string>();
  const walk = (n: string) => {
    if (seen.has(n)) return;
    seen.add(n);
    const s = specsByName.get(n);
    if (s) for (const dep of s.imports) walk(dep);
    const code = readGeneratedModuleText(root, n, staged) ?? "";
    closure.push(`${n}:${sha(code)}`);
  };
  walk(name);
  await remembered(memory, entry(root, "simulate", `load ${name}`, { modules: closure.join(",") }, false), async () => {
    await loadDomain(name);
    return true;
  }, Boolean);
}

function cleanPriorProofToolDirs(root: string) {
  const proofRoot = path.join(root, "gen", "proof");
  if (!fs.existsSync(proofRoot)) return;
  for (const unit of fs.readdirSync(proofRoot, { withFileTypes: true })) {
    if (!unit.isDirectory() || unit.name.startsWith(".")) continue;
    const unitDir = path.join(proofRoot, unit.name);
    for (const item of fs.readdirSync(unitDir, { withFileTypes: true })) {
      if (item.isDirectory()) fs.rmSync(path.join(unitDir, item.name), { recursive: true, force: true });
    }
  }
}

function tsconfigMayIncludeGenProof(root: string): boolean {
  const file = path.join(root, "tsconfig.json");
  if (!fs.existsSync(file)) return false;
  try {
    const raw = fs.readFileSync(file, "utf8")
      .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "$1")
      .replace(/,\s*([}\]])/g, "$1");
    const parsed = JSON.parse(raw) as { include?: unknown; exclude?: unknown; files?: unknown };
    if (Array.isArray(parsed.exclude) && parsed.exclude.some((e) => typeof e === "string" && /^(?:\.\/)?gen(?:\/proof)?(?:\/\*+|\/)?$/.test(e))) {
      return false;
    }
    if (Array.isArray(parsed.files) && !Array.isArray(parsed.include)) return false;
    if (!Array.isArray(parsed.include)) return true;
    return parsed.include.some((p) => {
      if (typeof p !== "string") return true;
      const norm = p.replace(/^\.\//, "");
      return norm === "." || norm === "*" || norm.startsWith("**") || norm === "gen" || norm === "gen/" || norm.startsWith("gen/proof") || norm.startsWith("gen/**") || norm.startsWith("gen/*/");
    });
  } catch {
    return true;
  }
}

interface TargetTypecheckEntry {
  lang: TargetLang;
  label: string;
  primary: boolean;
  outcome?: StageOutcome;
}

interface OwnerTypecheckResult {
  skipped: boolean;
  entries: TargetTypecheckEntry[];
}

function ownerForTargetLang(ownerCfg: ResolvedOwnerConfig, targetLang: TargetLang): ResolvedOwnerConfig {
  if (targetLang === ownerCfg.lang) return ownerCfg;
  const typesMode = targetLang === "vibelang" ? "vibelang"
    : targetLang === "ts" ? "tsc"
    : targetLang === "rust" ? "cargo"
    : targetLang === "python" ? "pyright"
    : targetLang === "solidity" ? "forge"
    : targetLang === "solana" ? "anchor"
    : "skip";
  return {
    ...ownerCfg,
    lang: targetLang,
    stages: { ...ownerCfg.stages, types: typesMode },
  };
}

function missingManifestFallback(root: string, dir: string, lang: TargetLang): { ok: boolean; summary: string; where: string } {
  if (lang === "vibelang" || lang === "ts") {
    const code = ["src", "test"].filter((d) => fs.existsSync(path.join(root, dir, d)));
    return {
      ok: !code.length,
      summary: code.length
        ? `${code.join(" and ")} exist but there is no tsconfig.json, so nothing checks them against the generated contract; run \`${vibestackCommand("init")}\` to add one`
        : "skipped: there is no tsconfig.json and no src/ or test/",
      where: "src/ and test/",
    };
  }
  const manifestName = lang === "solana" ? "Anchor.toml"
    : lang === "rust" ? "Cargo.toml"
    : lang === "python" ? "pyproject.toml"
    : lang === "solidity" ? "foundry.toml"
    : "manifest";
  const dirsToCheck = lang === "python" ? ["src", "tests", "test"] : lang === "solidity" ? ["src", "test"] : ["src", "tests"];
  const code = dirsToCheck.filter((d) => fs.existsSync(path.join(root, dir, d)));
  return {
    ok: !code.length,
    summary: code.length
      ? `${code.join(" and ")} exist but there is no ${manifestName}, so nothing checks them against the generated contract`
      : `skipped: there is no ${manifestName} and no ${dirsToCheck[0]}/ or ${dirsToCheck[1]}/`,
    where: `${dirsToCheck[0]}/ and ${dirsToCheck[1]}/`,
  };
}

function startTypesAndProof(
  root: string,
  memory: Memory,
  config: ResolvedVibestackConfig,
  dirs: readonly string[],
  ownerConfigs: ReadonlyMap<string, ResolvedOwnerConfig>,
  specs: Spec[],
  models: Model[],
  srcFiles: SrcFile[],
  unproved: Record<string, Accepted | undefined>,
  accept: false | "frozen" | "reviews" | "unproved",
  proofSignal: AbortSignal,
  proofTextsRead: ReadonlyMap<string, string>,
  observe?: StartPhase,
  filter?: { readonly runTypes: boolean; readonly runProof: boolean; readonly frozen?: boolean },
) {
  const runTypes = filter?.runTypes ?? true;
  const runProof = filter?.runProof ?? true;
  const frozen = filter?.frozen ?? (accept === "frozen");
  if (runProof) cleanPriorProofToolDirs(root);
  const anyTypes = runTypes && dirs.some((dir) => ownerConfigs.get(dir)!.stages.types !== "skip");
  const typed = anyTypes ? observe?.("types") : undefined;
  const typechecks: Promise<OwnerTypecheckResult>[] = !anyTypes
    ? []
    : dirs.map(async (dir): Promise<OwnerTypecheckResult> => {
      const ownerCfg = ownerConfigs.get(dir)!;
      if (ownerCfg.stages.types === "skip") return { skipped: true, entries: [] };
      const targetLangs = ownerCfg.targets.filter((lang) => lang !== "specs-only");
      const entries = await Promise.all(targetLangs.map(async (targetLang): Promise<TargetTypecheckEntry | undefined> => {
        const primary = targetLang === ownerCfg.lang;
        const backend = (await loadTarget(targetLang))
          ?? (primary && ownerCfg.stages.types === "tsc" ? await loadTarget("ts")
            : primary && ownerCfg.stages.types === "vibelang" ? await loadTarget("vibelang")
            : undefined);
        const label = backend?.label ?? (primary ? ownerCfg.stages.types : targetLang);
        if (!backend) {
          if (!primary) return undefined;
          return {
            lang: targetLang,
            label,
            primary,
            outcome: { ok: false, summary: `no target backend registered for "${targetLang}"`, cacheable: false },
          };
        }
        const outcome = await backend.typecheck({
          root,
          ownerDir: path.join(root, dir),
          dirPrefix: dir,
          owner: ownerForTargetLang(ownerCfg, targetLang),
          frozen,
          memory,
        });
        return { lang: targetLang, label, primary, outcome };
      }));
      return { skipped: false, entries: entries.filter((e): e is TargetTypecheckEntry => e !== undefined) };
    });
  if (typed) void Promise.allSettled(typechecks).then(() => typed());
  const rootTypesIdx = anyTypes ? dirs.indexOf("") : -1;
  const waitRootTypes = rootTypesIdx >= 0 && tsconfigMayIncludeGenProof(root) ? typechecks[rootTypesIdx] : undefined;
  const startProof = (): Promise<{ results: Result[]; ledger?: Record<string, Accepted> }> => {
    if (!runProof) return Promise.resolve({ results: [] });
    const proved = observe?.("proof");
    const p = proofStage(root, memory, specs, models, srcFiles, unproved, accept, proofSignal, proofTextsRead, config.spec.dir);
    if (proved) void p.then(() => proved(), () => proved());
    return p;
  };
  const proving = waitRootTypes ? waitRootTypes.then(startProof, startProof) : startProof();
  return { anyTypes, typechecks, proving };
}

export async function buildReplaySteps(
  model: Model,
  tested: NonNullable<Simulation["tested"]>,
  loadDomain: (name: string) => Promise<any>,
  opaqueTraces?: Simulation["opaqueTraces"],
): Promise<Step[][]> {
  const domain = await loadDomain(model.name);
  const replayFrom = (traceEvents: readonly Record<string, unknown>[], tables?: Step["tables"]): Step[] => {
    if (tables) standIn(domain, [{ tables }]);
    const steps: Step[] = [{ state: domain.initial, ...(tables ? { tables } : {}) }];
    let cur = domain.initial;
    for (const sent of traceEvents) {
      const { by, ...carried } = sent;
      const next = domain.step(cur, carried, by);
      const out = model.output ? next.out : undefined;
      cur = model.output ? next.state : next;
      steps.push({ event: sent as Step["event"], state: cur, ...(out !== undefined ? { out } : {}) });
    }
    return steps;
  };
  if (model.opaques.length && opaqueTraces?.length) {
    return opaqueTraces.map(({ events, tables }) => replayFrom(events as Record<string, unknown>[], tables));
  }
  return tested.traces.map((traceEvents) => replayFrom(traceEvents as Record<string, unknown>[]));
}

async function runReplayBatchForLang(
  lang: TargetLang,
  reqs: readonly ReplayRequest[],
): Promise<StageOutcome[]> {
  if (reqs.length === 0) return [];
  if (lang === "rust") {
    const { replayRustBatch } = await import("./targets/rust.ts");
    return replayRustBatch(reqs);
  }
  if (lang === "python") {
    const { replayPythonBatch } = await import("./targets/python.ts");
    return replayPythonBatch(reqs);
  }
  if (lang === "solana") {
    const { replaySolanaBatch } = await import("./targets/solana.ts");
    return replaySolanaBatch(reqs);
  }
  const backend = await loadTarget(lang);
  if (!backend?.replay) return [];
  return Promise.all(reqs.map((req) => backend.replay!(req)));
}

interface TargetReplay {
  spec: Spec;
  model: Model;
  tested?: Simulated;
  opaqueTraces?: Simulation["opaqueTraces"];
  quintTraces?: Step[][];
}

async function replayTargetGroup(
  root: string,
  ownerDirPrefix: string,
  ownerCfg: ResolvedOwnerConfig,
  entries: readonly TargetReplay[],
  loadDomain: (name: string) => Promise<any>,
  memory: Memory,
  frozen: boolean,
): Promise<Result[]> {
  const replayLangs: TargetLang[] = [];
  for (const lang of ownerCfg.targets) {
    if (lang === "vibelang" || lang === "ts" || lang === "specs-only") continue;
    const backend = await loadTarget(lang);
    if (backend?.replay) replayLangs.push(lang);
  }
  if (!replayLangs.length || !entries.length) return [];
  const projected = replayLangs.some((lang) => lang !== "rust" && lang !== "python")
    ? await Promise.all(entries.flatMap(({ spec, model, tested, opaqueTraces }) => tested
      ? [buildReplaySteps(model, tested, loadDomain, opaqueTraces).then((traces) => ({ spec, model, traces }))]
      : []))
    : [];
  const observations = entries.flatMap(({ spec, model, quintTraces }) => quintTraces ? [{ spec, model, traces: quintTraces }] : []);
  const perLangResults = await Promise.all(replayLangs.map(async (lang): Promise<Result[]> => {
    const prepared = lang === "rust" || lang === "python" ? observations : projected;
    const reqs: ReplayRequest[] = prepared.map(({ spec, model, traces }) => ({
      root,
      ownerDir: path.join(root, ownerDirPrefix),
      owner: ownerForTargetLang(ownerCfg, lang),
      spec,
      model,
      traces,
      wireRoundtrip: true,
      frozen,
      memory,
    }));
    const outcomes = await runReplayBatchForLang(lang, reqs);
    if (outcomes.length !== prepared.length) {
      return [{ ok: false, stage: "replay", summary: `${lang} returned ${outcomes.length} results for ${prepared.length} modules`, detail: "" }];
    }
    return outcomes.map((outcome, i): Result => {
      const spec = prepared[i]!.spec;
      return {
        ok: outcome.ok,
        stage: "replay",
        summary: `${spec.file}: ${outcome.summary}`,
        detail: outcome.ok ? "" : indent(outcome.detail ?? ""),
        where: spec.file,
      };
    });
  }));
  return perLangResults.flat();
}

function isCargoOwner(ownerCfg: ResolvedOwnerConfig): boolean {
  return ownerCfg.targets.includes("rust") || ownerCfg.targets.includes("solana");
}

async function runCustomShellCommand(
  command: string,
  cwd: string,
  mode: TestProfile,
): Promise<{ ok: boolean; output: string }> {
  const shell = process.platform === "win32" ? "cmd" : "sh";
  const flag = process.platform === "win32" ? "/c" : "-c";
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(mode === "nightly" ? { VIBESTACK_NIGHTLY: "1" } : {}),
  };
  const res = await exec(shell, [flag, command], cwd, env);
  const output = `${res.stdout}\n${res.stderr}`.trim();
  return {
    ok: res.status === 0 && !res.stopped,
    output: res.stopped ? `${res.stopped}\n${output}`.trim() : output,
  };
}

function resolveCustomTestCommand(_ownerDir: string, ownerCfg: ResolvedOwnerConfig): string | undefined {
  if (ownerCfg.testCommand) return ownerCfg.testCommand;
  return undefined;
}

async function withNightlyEnv<T>(mode: TestProfile, fn: () => Promise<T>): Promise<T> {
  if (mode !== "nightly") return fn();
  const previous = process.env.VIBESTACK_NIGHTLY;
  process.env.VIBESTACK_NIGHTLY = "1";
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.VIBESTACK_NIGHTLY;
    else process.env.VIBESTACK_NIGHTLY = previous;
  }
}

export async function runOwnerVerifyStages(
  root: string,
  dirs: readonly string[],
  ownerConfigs: ReadonlyMap<string, ResolvedOwnerConfig>,
  specs: Spec[],
  modelsMap: ReadonlyMap<string, Model>,
  memory: Memory,
  within: (dir: string, r: Result) => Result,
  report: (r: Result) => void,
  manifestExtraFiles: Set<string>,
  mode: TestProfile = "normal",
  frozen = false,
  srcFiles?: readonly SrcFile[],
): Promise<boolean> {
  const perDir = await withNightlyEnv(mode, () => allDone(dirs.map(async (dir) => {
    const ownerCfg = ownerConfigs.get(dir)!;
    const emitted: Result[] = [];
    const extraFiles: string[] = [];
    let dirCacheSafe = true;
    const auditActive = ownerCfg.stages.audit !== undefined && ownerCfg.stages.audit !== "skip";
    if (ownerCfg.stages.verify === "none" || ownerCfg.stages.verify === "audit") {
      for (const target of ownerCfg.targets) {
        if (target !== "rust" && target !== "python") continue;
        const scope = target === "rust" ? "Rust harnesses (Kani or Verus)" : "Python symbolic execution (CrossHair)";
        emitted.push(within(dir, { ok: true, stage: "skipped", summary: `${scope}: stages.verify is "${ownerCfg.stages.verify}"`, detail: "" }));
      }
    }
    if (ownerCfg.stages.verify === "none" && !auditActive) {
      return { dir, cacheSafe: dirCacheSafe, emitted, extraFiles };
    }
    const ownerDir = path.join(root, dir);
    const runCustomVerify = async (cmd: string) => {
      dirCacheSafe = false;
      const outcome = await runCustomShellCommand(cmd, ownerDir, mode);
      emitted.push(within(dir, {
        ok: outcome.ok,
        stage: "proof",
        summary: outcome.ok ? `custom verify (${cmd})` : `custom verify failed (${cmd})`,
        detail: outcome.ok ? "" : indent(outcome.output),
        where: cmd,
      }));
    };
    if (ownerCfg.stages.verify === "custom") {
      if (!ownerCfg.verifyCommand) {
        dirCacheSafe = false;
        emitted.push(within(dir, {
          ok: false,
          stage: "proof",
          summary: 'stages.verify is "custom" but verifyCommand is not configured',
          detail: "",
          where: "vibestack.json",
        }));
      } else {
        await runCustomVerify(ownerCfg.verifyCommand);
      }
      return { dir, cacheSafe: dirCacheSafe, emitted, extraFiles };
    }
    const targetOutcomes = await allDone(ownerCfg.targets.map(async (targetLang) => {
      const backend = await loadTarget(targetLang);
      if (!backend?.verify) return { handled: false as const };
      const verifyReq: VerifyRequest & { readonly mode: TestProfile } = {
        root,
        ownerDir,
        dirPrefix: dir,
        owner: ownerForTargetLang(ownerCfg, targetLang),
        specs,
        models: modelsMap,
        ...(srcFiles ? { srcFiles } : {}),
        memory,
        mode,
        frozen,
      };
      const outcome = await backend.verify(verifyReq);
      return { handled: true as const, outcome };
    }));
    let handledByBackend = false;
    for (const entryRes of targetOutcomes) {
      if (!entryRes.handled) continue;
      const outcome = entryRes.outcome;
      if (!outcome) continue;
      handledByBackend = true;
      if (!outcome.cacheable) dirCacheSafe = false;
      for (const f of outcome.extraFiles ?? []) extraFiles.push(f);
      emitted.push(within(dir, {
        ok: outcome.ok,
        stage: "proof",
        summary: outcome.summary,
        detail: outcome.ok ? "" : indent((outcome.detail ?? "").trim()),
        ...(outcome.where ? { where: outcome.where } : {}),
      }));
    }
    if (!handledByBackend && ownerCfg.stages.verify !== "none") {
      dirCacheSafe = false;
      emitted.push(within(dir, {
        ok: false,
        stage: "proof",
        summary: `no target ran the configured ${ownerCfg.stages.verify} verifier for ${ownerCfg.targets.join(", ")}`,
        detail: "",
        where: "vibestack.json",
      }));
    }
    return { dir, cacheSafe: dirCacheSafe, emitted, extraFiles };
  })));

  let cacheSafe = true;
  for (const item of perDir) {
    if (!item.cacheSafe) cacheSafe = false;
    for (const f of item.extraFiles) manifestExtraFiles.add(f);
    for (const r of item.emitted) report(r);
  }
  return cacheSafe;
}

export async function runOwnerTestsStages(ctx: {
  root: string;
  config: ResolvedVibestackConfig;
  dirs: readonly string[];
  ownerConfigs: ReadonlyMap<string, ResolvedOwnerConfig>;
  specs: Spec[];
  memory: Memory;
  mode: TestProfile;
  skipTests?: boolean;
  frozen?: boolean;
  manifestExtraFiles: Set<string>;
  onCitations: (rows: readonly Citation[]) => void;
  within: (dir: string, r: Result) => Result;
  toResult: (r: Reported) => Result;
  report: (r: Result) => void;
  skip: (stages: string, why: string) => void;
  observe?: StartPhase;
}): Promise<boolean> {
  const { root, config, dirs, ownerConfigs, specs, memory, mode, skipTests = false, frozen, manifestExtraFiles, onCitations, within, toResult, report, skip, observe } = ctx;
  if (!dirs.some((dir) => ownerConfigs.get(dir)!.stages.tests !== "skip")) {
    skip("tests", "disabled by vibestack config");
    return true;
  }
  const tested = observe?.("tests");
  let cacheSafe = true;
  const runsVitest = (dir: string) => {
    const cfg = ownerConfigs.get(dir);
    return dirs.includes(dir) && cfg?.stages.tests === "vitest" && !cfg.testCommand
      && (cfg.lang === "vibelang" || cfg.lang === "ts");
  };
  const maxWorkers = Math.max(1, Math.floor(os.availableParallelism() / Math.max(1, dirs.length * activePeerCount())));
  const usable = Math.min(os.totalmem(), process.constrainedMemory() || Number.POSITIVE_INFINITY);
  const packagesAtOnce = Math.max(1, Math.floor(usable / TEST_PACKAGE_BYTES));
  try {
    const allTestRows = await withSpecDir(config.spec.dir, () => pool(dirs, async (dir): Promise<Reported<"tests" | "skipped">[]> => {
      const ownerCfg = ownerConfigs.get(dir)!;
      if (ownerCfg.stages.tests === "skip") return [];
      const ownerDir = path.join(root, dir);
      const rows: Reported<"tests" | "skipped">[] = [];
      const customTestCmd = resolveCustomTestCommand(ownerDir, ownerCfg);
      const nonTsTargets = ownerCfg.targets.filter((lang) => lang !== "vibelang" && lang !== "ts" && lang !== "specs-only");
      if (customTestCmd) {
        if (!skipTests) {
          cacheSafe = false;
          const outcome = await runCustomShellCommand(customTestCmd, ownerDir, mode);
          rows.push([
            outcome.ok,
            "tests",
            outcome.ok ? `pass (${customTestCmd})` : `${customTestCmd} failed`,
            outcome.ok ? "" : indent(outcome.output),
            customTestCmd,
          ]);
        }
      } else {
        for (const targetLang of nonTsTargets) {
          const backend = await loadTarget(targetLang);
          if (skipTests || !backend?.runTests) continue;
          const outcome = await backend.runTests({
            root,
            ownerDir,
            dirPrefix: dir,
            owner: ownerForTargetLang(ownerCfg, targetLang),
            specs,
            mode,
            fresh: memory.fresh,
            frozen,
            maxWorkers,
            memory,
          });
          if (!outcome) continue;
          if (!outcome.cacheable) cacheSafe = false;
          for (const f of outcome.extraFiles ?? []) manifestExtraFiles.add(f);
          rows.push([outcome.ok, "tests", outcome.summary, indent((outcome.detail ?? "").trim()), outcome.where]);
        }
      }
      const hasTsTarget = ownerCfg.targets.some((lang) => lang === "vibelang" || lang === "ts")
        || (ownerCfg.lang === "specs-only" && nonTsTargets.length === 0);
      const isSecondaryTs = nonTsTargets.length > 0 && ownerCfg.lang !== "vibelang" && ownerCfg.lang !== "ts";
      const willRunTsTests = !customTestCmd && hasTsTarget && (!isSecondaryTs || fs.existsSync(path.join(ownerDir, "package.json")));
      if (nonTsTargets.length > 0) {
        const polyCheck = checkPolyglotTestFiles(root, dir, specs, ownerCfg);
        const polyProblems = willRunTsTests
          ? polyCheck.problems.filter(([, , summary]) => !summary.includes("citations name no story or rule of the spec"))
          : polyCheck.problems;
        rows.push(...polyProblems, ...polyCheck.notes);
        if (!willRunTsTests) onCitations(polyCheck.citations);
      }
      if (willRunTsTests) {
        const tsRows = await tests(root, dir, specs, (key, ran, keep) =>
          remembered(memory, entry(root, "tests", dir, { inputs: key }), ran, keep),
        mode, memory.fresh, ownerCfg.stages.tests === "vitest", {
          maxWorkers, skipRun: skipTests, onCitations, runsVitest, onUncacheable: () => { cacheSafe = false; },
        });
        rows.push(...tsRows);
      }
      return rows;
    }, packagesAtOnce));
    for (let i = 0; i < dirs.length; i++) {
      for (const r of allTestRows[i]) report(within(dirs[i], toResult(r)));
    }
    return cacheSafe;
  } finally {
    tested?.();
  }
}

async function reportTypecheckResults(
  root: string,
  dirs: readonly string[],
  ownerConfigs: ReadonlyMap<string, ResolvedOwnerConfig>,
  typechecks: readonly Promise<OwnerTypecheckResult>[],
  within: (dir: string, r: Result) => Result,
  report: (r: Result) => void,
  manifestExtraFiles: Set<string>,
): Promise<boolean> {
  let cacheSafe = true;
  const typesResults = await Promise.allSettled(typechecks);
  for (const [i, dir] of dirs.entries()) {
    const ownerCfg = ownerConfigs.get(dir)!;
    const res = typesResults[i];
    const types = (ok: boolean, summary: string, detail = "", where = "src/ and test/") => report(within(dir, { ok, stage: "types", summary, detail: ok ? "" : detail, where }));
    if (res.status === "rejected") {
      if (res.reason instanceof InstallationChanged) throw res.reason;
      const compilerLabel = targetLabelOf(ownerCfg.lang, ownerCfg.stages.types);
      types(false, `the ${compilerLabel} compiler could not run`, indent(String(res.reason)));
    } else if (!res.value.skipped) {
      for (const entryItem of res.value.entries) {
        if (entryItem.outcome) {
          const outcome = entryItem.outcome;
          if (!outcome.cacheable) cacheSafe = false;
          for (const f of outcome.extraFiles ?? []) manifestExtraFiles.add(f);
          types(outcome.ok, outcome.summary, indent((outcome.detail ?? "").trim()), outcome.where ?? "src/ and test/");
        } else if (entryItem.primary) {
          const fb = missingManifestFallback(root, dir, entryItem.lang);
          types(fb.ok, fb.summary, "", fb.where);
        }
      }
    }
  }
  return cacheSafe;
}

function createExploreScheduler(
  root: string,
  dirs: readonly string[],
  ownerConfigs: ReadonlyMap<string, ResolvedOwnerConfig>,
  memory: Memory,
  mode: TestProfile,
  running: Promise<unknown>[],
  exploreSignal: AbortSignal,
  observe?: StartPhase,
) {
  const exploreRemembered = new Map<string, number>();
  const anyExplore = dirs.some((dir) => ownerConfigs.get(dir)!.stages.explore !== "skip");
  const explored = !anyExplore ? undefined : observe?.("explore");
  const launchFor = (dir: string): Promise<Reported<"explore" | "skipped">[]> => {
    const ownerCfg = ownerConfigs.get(dir)!;
    return ownerCfg.stages.explore === "skip"
      ? Promise.resolve([] as Reported<"explore" | "skipped">[])
      : explore(path.join(root, dir), (key, ran, keep) => {
        exploreRemembered.set(dir, (exploreRemembered.get(dir) ?? 0) + 1);
        return remembered(memory, entry(root, "explore", dir, { inputs: key }), ran, keep);
      }, mode, root, { owner: ownerCfg, signal: exploreSignal });
  };
  const immediate = dirs.map((dir) => {
    const ownerCfg = ownerConfigs.get(dir)!;
    if (ownerCfg.stages.explore === "skip" || isCargoOwner(ownerCfg)) return undefined;
    const p = launchFor(dir);
    running.push(p.catch(() => {}));
    return p;
  });
  const finish = (): Promise<Reported<"explore" | "skipped">[][]> | undefined => {
    if (!anyExplore) return undefined;
    const p = allDone(dirs.map((dir, idx) => {
      const existing = immediate[idx];
      if (existing) return existing;
      const next = launchFor(dir);
      running.push(next.catch(() => {}));
      return next;
    })).finally(() => explored?.());
    running.push(p.catch(() => {}));
    return p;
  };
  return { exploreRemembered, finish };
}

interface ResolvedCheckFilter {
  readonly selectedStages?: ReadonlySet<CheckStage>;
  readonly selectedDirs?: ReadonlySet<string>;
}

function resolveCheckFilter(
  only: readonly string[] | undefined,
  config: ResolvedVibestackConfig,
  owners: ReadonlyMap<string, ResolvedOwnerConfig>,
): ResolvedCheckFilter | { readonly error: Result } {
  if (!only?.length) return {};
  const selectedStages = new Set<CheckStage>();
  const selectedDirs = new Set<string>();
  const byArea = new Map<string, string>();
  const validOwnerLabels = new Set<string>();
  for (const [area, cfg] of Object.entries(config.spec.ownerConfigs)) {
    const prefix = cfg.dir ? `${cfg.dir}/` : "";
    if (owners.has(prefix)) {
      byArea.set(area, prefix);
      validOwnerLabels.add(area);
      if (cfg.dir) validOwnerLabels.add(cfg.dir);
    }
  }
  const byBasename = new Map<string, string[]>();
  for (const dir of owners.keys()) {
    if (!dir) {
      validOwnerLabels.add("root");
      continue;
    }
    const trimmed = dir.slice(0, -1);
    validOwnerLabels.add(trimmed);
    const base = path.posix.basename(trimmed);
    const list = byBasename.get(base) ?? [];
    list.push(dir);
    byBasename.set(base, list);
  }
  const matchOwner = (token: string): string | undefined => {
    if (token === "root" || token === ".") return owners.has("") ? "" : undefined;
    const areaHit = byArea.get(token);
    if (areaHit !== undefined) return areaHit;
    const cleaned = token.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    const withSlash = cleaned ? `${cleaned}/` : "";
    if (owners.has(withSlash)) return withSlash;
    const baseHits = byBasename.get(cleaned);
    if (baseHits?.length === 1) return baseHits[0];
    return undefined;
  };
  const unknownError = (tok: string): { readonly error: Result } => ({
    error: {
      ok: false,
      stage: "model",
      summary: `unknown --only target "${tok}"`,
      detail: `    Valid stages: ${CHECK_STAGES.join(", ")}\n    Valid owners: ${[...validOwnerLabels].sort().join(", ") || "root"}`,
    },
  });
  for (const raw of only) {
    const tok = raw.trim();
    if (!tok) return unknownError(raw);
    if (tok.startsWith("stage:")) {
      const stageName = tok.slice("stage:".length);
      if (!CHECK_STAGE_SET.has(stageName)) return unknownError(tok);
      selectedStages.add(stageName as CheckStage);
    } else if (tok.startsWith("owner:")) {
      const ownerHit = matchOwner(tok.slice("owner:".length));
      if (ownerHit === undefined) return unknownError(tok);
      selectedDirs.add(ownerHit);
    } else if (CHECK_STAGE_SET.has(tok)) {
      selectedStages.add(tok as CheckStage);
    } else {
      const ownerHit = matchOwner(tok);
      if (ownerHit === undefined) return unknownError(tok);
      selectedDirs.add(ownerHit);
    }
  }
  const active = selectedDirs.size ? selectedDirs : owners.keys();
  if (selectedStages.has("verify") && [...active].every((dir) => owners.get(dir)!.stages.verify === "none")) {
    return { error: { ok: false, stage: "proof", summary: "no verifier selected for --only verify", detail: "Set stages.verify for an active owner.", where: "vibestack.json" } };
  }
  return {
    ...(selectedStages.size ? { selectedStages } : {}),
    ...(selectedDirs.size ? { selectedDirs } : {}),
  };
}

function stageNeedsFor(selectedStages?: ReadonlySet<CheckStage>) {
  const needAlways = !selectedStages || selectedStages.has("always");
  const needSometimes = !selectedStages || selectedStages.has("sometimes");
  const needReplay = !selectedStages || selectedStages.has("replay");
  const needTraces = !selectedStages || selectedStages.has("traces");
  return {
    needAlways,
    needSometimes,
    needReplay,
    needTraces,
    needSim: needAlways || needSometimes || needReplay || needTraces,
    needTypes: !selectedStages || selectedStages.has("types"),
    needProof: !selectedStages || selectedStages.has("proof"),
    needVerify: !selectedStages || selectedStages.has("verify"),
    needTests: !selectedStages || selectedStages.has("tests"),
    needExplore: !selectedStages || selectedStages.has("explore"),
    needReview: !selectedStages || selectedStages.has("review"),
  };
}

async function runTracesStage(ctx: {
  root: string;
  dirs: string[];
  scripts: Map<string, Record<string, string>>;
  ownerConfigs: ReadonlyMap<string, ResolvedOwnerConfig>;
  machines: Map<string, Machine>;
  loadDomain: (name: string) => Promise<Machine["domain"]>;
  domainsLoaded?: Promise<void>;
  memory: Memory;
  wrote: Map<string, string>;
  mode: TestProfile;
  within: (dir: string, r: Result) => Result;
  toResult: (r: Reported) => Result;
  report: (r: Result) => void;
  observe?: StartPhase;
}): Promise<boolean> {
  const { root, dirs, scripts, ownerConfigs, machines, loadDomain, domainsLoaded, memory, wrote, mode, within, toResult, report, observe } = ctx;
  let cacheSafe = true;
  const traced = observe?.("traces");
  try {
    await (domainsLoaded ?? loadConformanceDomains(root, dirs, scripts, ownerConfigs, machines, loadDomain));
    const tracesRemembered = new Map<string, number>();
    const allTraceRows = await allDone(dirs.map(async (dir) => {
      const ownerCfg = ownerConfigs.get(dir)!;
      const backend = await loadTarget(ownerCfg.lang);
      const ownerDir = path.join(root, dir);
      return conformance(ownerDir, machines, scripts.get(dir)!, (key, ran, keep) => {
        tracesRemembered.set(dir, (tracesRemembered.get(dir) ?? 0) + 1);
        return remembered(memory, entry(root, "traces", dir, { inputs: key }), ran, keep && ((v) => {
          const kept = keep(v);
          if (!kept) cacheSafe = false;
          return kept;
        }));
      }, wrote, mode, {
        owner: ownerCfg,
        inputFingerprint: backend?.inputFingerprint
          ? (kind, m) => backend.inputFingerprint!(ownerDir, kind, m)
          : undefined,
      });
    }));
    for (let i = 0; i < dirs.length; i++) {
      const driverRows = allTraceRows[i].filter(([ok, , , , where]) =>
        ok && (!!where?.startsWith("test/drivers/") || !!where?.startsWith("script driver:") || !!where?.startsWith("driver "))).length;
      if (driverRows > (tracesRemembered.get(dirs[i]) ?? 0)) cacheSafe = false;
      for (const r of allTraceRows[i]) report(within(dirs[i], toResult(r)));
    }
    return cacheSafe;
  } finally {
    traced?.();
  }
}

async function settleSimulationsAndReplay(ctx: {
  root: string;
  frozen: boolean;
  activeDirs: readonly string[];
  ownerConfigs: ReadonlyMap<string, ResolvedOwnerConfig>;
  replayOwners: ReadonlyMap<string, string[]>;
  simulations: readonly { spec: Spec; model: Model; simulated: Promise<Simulation> }[];
  started: { typechecks: readonly Promise<OwnerTypecheckResult>[] } | undefined;
  needReplay: boolean;
  needTraces: boolean;
  selectedStages?: ReadonlySet<CheckStage>;
  machines: Map<string, Machine>;
  loadDomain: (name: string) => Promise<any>;
  memory: Memory;
  running: Promise<unknown>[];
  report: (r: Result) => void;
  skip: (stages: string, why: string) => void;
}): Promise<void> {
  const { root, activeDirs, ownerConfigs, simulations, started, needReplay, needTraces, selectedStages, machines, loadDomain, memory, running, report, skip } = ctx;
  const config = loadConfig(root);
  const replayByOwner = new Map<string, TargetReplay[]>();
  for (const { spec, model, simulated } of simulations) {
    const { said, tested, opaqueTraces, quintTraces } = await simulated;
    if (tested) machines.set(model.name, { domain: undefined as any, model, found: tested });
    const visibleSaid = selectedStages
      ? said.filter((r) => selectedStages.has(r.stage as CheckStage) || (!r.ok && (needReplay || needTraces)))
      : said;
    visibleSaid.forEach(report);
    if (!selectedStages) {
      const ran = new Set(said.map((r) => r.stage));
      const notRun = (["sometimes", "replay"] as const).filter((s) => !ran.has(s) && (s !== "sometimes" || model.sometimes.length));
      if (notRun.length && said.some((r) => !r.ok)) skip(`${notRun.join(" and ")} of ${spec.file}`, "simulation stopped at the failure above");
    }
    if (!needReplay || !said.every((r) => r.ok)) continue;
    const nativeDirs = ctx.replayOwners.get(spec.name) ?? [];
    if (nativeDirs.length && !quintTraces?.length) {
      report({ ok: false, stage: "replay", summary: `${spec.file}: missing Quint observations for native replay`, detail: "", where: spec.file });
      continue;
    }
    const owned = ownerFrom(root, spec.file, config.spec);
    const primary = owned ? `${owned}/` : "";
    const replayDirs = new Set(nativeDirs);
    if (tested && activeDirs.includes(primary)) replayDirs.add(primary);
    for (const dir of replayDirs) {
      const list = replayByOwner.get(dir) ?? [];
      list.push({ spec, model, ...(dir === primary ? { tested, opaqueTraces } : {}), quintTraces });
      replayByOwner.set(dir, list);
    }
  }
  if (replayByOwner.size > 0) {
    const replayTasks = [...replayByOwner.entries()].map(([ownerDirPrefix, entries]) => {
      const task = (async (): Promise<Result[]> => {
        const ownerCfg = ownerConfigs.get(ownerDirPrefix) ?? ownerConfigFor(root, ownerDirPrefix);
        if (started && isCargoOwner(ownerCfg)) {
          const idx = activeDirs.indexOf(ownerDirPrefix);
          if (idx >= 0 && idx < started.typechecks.length) await started.typechecks[idx].catch(() => {});
        }
        return replayTargetGroup(root, ownerDirPrefix, ownerCfg, entries, loadDomain, memory, ctx.frozen);
      })();
      task.catch(() => {});
      running.push(task.catch(() => {}));
      return task;
    });
    const allReplays = await allDone(replayTasks);
    for (const replayResults of allReplays) replayResults.forEach(report);
  }
}

async function finishExploreStage(
  dirs: readonly string[],
  explorePromise: Promise<Reported[][]> | undefined,
  exploreRemembered: ReadonlyMap<string, number>,
  within: (dir: string, r: Result) => Result,
  toResult: (r: Reported) => Result,
  report: (r: Result) => void,
  skip: (stages: string, why: string) => void,
): Promise<boolean> {
  if (!explorePromise) {
    skip("explore", "disabled by vibestack config");
    return true;
  }
  let cacheSafe = true;
  const allExploreRows = await explorePromise;
  for (let i = 0; i < dirs.length; i++) {
    const exploredPages = allExploreRows[i].filter(([ok, stage]) => ok && stage === "explore").length;
    if (exploredPages > (exploreRemembered.get(dirs[i]) ?? 0)) cacheSafe = false;
    for (const r of allExploreRows[i]) report(within(dirs[i], toResult(r)));
  }
  return cacheSafe;
}

const namedStages = (entries: readonly (readonly [boolean, string])[]): string[] =>
  entries.filter(([need]) => need).map(([, name]) => name);
const joinStages = (names: readonly string[]): string =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

function checkPrototype(root: string, dirs: string[] | undefined, specs: Spec[], report: (r: Result) => void) {
  const waiting = notesRow(root);
  if (waiting) report(waiting);
  const bindings: Citation[] = [];
  if (!dirs) return bindings;
  try {
    const markup = readStoryMarkup(root, dirs);
    if (!markup.bindings.length && !markup.errors.length) return bindings;
    const stories = attachCitationsToStories(extractStoriesFromSpecs(root, specs), citations(root, dirs), dirs, root, markup);
    const problems = storyLinkProblems(root, stories, markup);
    for (const story of stories) for (const mark of story.bindings) {
      const at = mark.file + ":" + mark.line;
      bindings.push({ spec: story.spec, heading: story.title, at });
      const rule = story.rules.find((r) => mark.quint && r.defs.includes(mark.quint));
      if (rule) bindings.push({ spec: story.spec, heading: rule.key, at });
    }
    report({
      stage: "prototype", ok: !problems.length,
      summary: problems.length ? problems.length + " broken story link(s)" : markup.bindings.length + " story links checked",
      detail: indent(problems.join("\n")), where: "data-story",
    });
  } catch (error) {
    report({ stage: "prototype", ok: false, summary: "cannot read story links", detail: String(error), where: "data-story" });
  }
  return bindings;
}

async function checkLocked(
  root: string,
  accept: false | "frozen" | "reviews" | "unproved",
  loaded: string,
  log: (result: Result) => void,
  mode: TestProfile,
  wrote: Map<string, string>,
  confirmReported: () => void,
  observe?: StartPhase,
  options?: CheckOptions,
): Promise<CheckManifestMeta | undefined> {
  const skipTests = options?.skipTests === true;
  const generated = observe?.("generation");
  const { seed } = profile(mode);
  let allOk = true;
  const report = (r: Result) => { allOk &&= r.ok; log(r); };
  const skip = (stages: string, why: string) => report({ ok: true, stage: "skipped", summary: `${stages}: ${why}`, detail: "" });
  const config = loadConfig(root);
  /**
   * The cache entries this run uses stay; recent entries of other branches and profiles survive pruning. An accept
   * reads them as a check does, since each is keyed by everything that decides it; only a nightly check recomputes.
   */
  const memory: Memory = { root, fresh: mode === "nightly", used: new Set() };
  const hasOnly = Boolean(options?.only?.length);
  /** Whether this run, but for `--frozen`, records the review once everything else passes: `accept`'s sign-off, or any check where the project needs none. */
  const recordable = accept === "reviews" || !config.signOff;
  const frozen = accept === "frozen";
  const partial = hasOnly || skipTests;
  const records = !partial && recordable && !frozen;
  /** Whether this run reads the sources again before it writes the ledger, to refuse a record of files that changed under it. */
  const guards = !partial && (records || accept === "unproved");
  let specs: Spec[];
  let srcFiles: SrcFile[];
  const proofTextsRead = new Map<string, string>();
  let guardSnap: GuardSnapshot | undefined;
  let lock: ReviewLock;
  /** The scripts of the root and of each owner, by its prefix (util.ts, `codeDirs`). */
  let scripts: Map<string, Record<string, string>>;
  let dirs: string[];
  try {
    dirs = codeDirs(root);
    srcFiles = readSrc(root);
    for (const file of proofFiles(root)) proofTextsRead.set(file, fs.readFileSync(path.join(root, file), "utf8"));
    specs = readSpecs(root);
    lock = readReviewLock(root);
    scripts = new Map(dirs.map((dir) => [dir, packageScripts(path.join(root, dir))]));
    if (guards) guardSnap = takeGuardSnapshot(root, config, dirs, proofTextsRead, specs.filter((s) => !isStd(s.file)).map((s) => s.file).sort());
  } catch (e) {
    generated?.();
    report({ ok: false, stage: "model", summary: (e as Error).message, detail: "" });
    return;
  }
  const ownerConfigs = ownerConfigsFor(root, dirs);
  const resolvedFilter = resolveCheckFilter(options?.only, config, ownerConfigs);
  if ("error" in resolvedFilter) {
    generated?.();
    report(resolvedFilter.error);
    return;
  }
  const { selectedStages, selectedDirs } = resolvedFilter;
  const isFiltered = Boolean(selectedStages || selectedDirs);
  const activeDirs = selectedDirs ? dirs.filter((d) => selectedDirs.has(d)) : dirs;
  const replayOwners = nativeReplayOwners(root, specs, new Map(activeDirs.map((dir) => [dir, ownerConfigs.get(dir)!])));
  const isActiveSpec = (spec: Spec): boolean => {
    if (!selectedDirs) return true;
    const owned = ownerFrom(root, spec.file, config.spec);
    return selectedDirs.has(owned ? `${owned}/` : "");
  };
  const { needReplay, needTraces, needSim, needTypes, needProof, needVerify, needTests, needExplore, needReview } = stageNeedsFor(selectedStages);

  await ensureTargetsLoaded(activeTargetLangs(ownerConfigs.values()));
  const valid: Spec[] = [];
  const models: Model[] = [];
  const machines = new Map<string, Machine>();
  /** Each spec's simulation starts once its model is generated; they run at once and are reported in the specs' order. */
  const simulations: { spec: Spec; model: Model; simulated: Promise<Simulation> }[] = [];
  const proofWork = new AbortController();
  let simulatedAll: EndPhase | undefined;
  let lastSimulation: number | undefined;
  const simulationSettled = observe && (() => { lastSimulation = performance.now(); });

  const staged = new Map<string, string>();
  const heldMap = new Map<string, Held>();
  const failedSpecs: string[] = [];
  const specsByName = new Map(specs.map((s) => [s.name, s]));
  const loadDomain = createDomainLoader(root, loaded, specsByName, staged);
  const tracesDir = path.join(root, SIMULATIONS);
  if (fs.existsSync(tracesDir)) fs.rmSync(tracesDir, { recursive: true, force: true });
  try {
    for await (const { spec, model, held, error } of generating(memory, specs, root, staged)) {
      let err: unknown = error;
      if (model && !err && !canSimulate(model) && model.ts.includes("export const ")) {
        try { await verifyDefinitionsLoad(memory, root, spec.name, specsByName, staged, loadDomain); } catch (e) { err = e; }
      }
      if (!model || err) {
        if (err instanceof InstallationChanged) throw err;
        failedSpecs.push(spec.name);
        staged.delete(path.join(root, "gen", `${spec.name}.ts`));
        report({ ok: false, stage: "model", summary: `${spec.file} is not a valid model`, detail: indent((err as Error).message.trim()), where: spec.file });
        if (needSim && isActiveSpec(spec)) skip(`always, sometimes and replay of ${spec.file}`, "it is not a valid model");
        continue;
      }
      valid.push(spec);
      if (held) heldMap.set(spec.name, held);
      if (!model.kind) models.push(model);
      report({ ok: true, stage: "model", summary: `${spec.file}: ${modelled(spec, model)}`, detail: "", where: spec.file });
      if (!needSim || !canSimulate(model) || (!isActiveSpec(spec) && !(needReplay && replayOwners.has(spec.name)))) continue;
      if (observe && !simulations.length) simulatedAll = observe("simulation");
      const simulated = simulation(memory, spec, specs, model, () => loadDomain(spec.name), seed, replayOwners.has(spec.name)).then((simulation) => {
        if (simulation.said.some((result) => !result.ok && result.stage === "sometimes")) proofWork.abort();
        return simulation;
      }, (error) => {
        proofWork.abort();
        throw error;
      });
      // Report a rejected simulation in the same order as other results.
      if (simulationSettled) void simulated.then(simulationSettled, simulationSettled);
      else simulated.catch(() => {});
      simulations.push({ spec, model, simulated });
    }
  } catch (e) {
    await Promise.allSettled(simulations.map((s) => s.simulated));
    throw e;
  }
  publishGen(root, staged, false);
  for (const name of failedSpecs) keepLast(root, name);
  const modelsMap = new Map(models.map((m) => [m.name, m]));
  mirrorGen(root, specs, undefined, staged, modelsMap);
  await emitTargetOwners(root, specs, modelsMap, undefined, heldMap);
  generated?.();
  /** A result about an owner's code names its package; the root's own reads as it always has. */
  const within = (dir: string, r: Result): Result => (dir ? { ...r, summary: `${dir.slice(0, -1)}: ${r.summary}`, where: dir.slice(0, -1) } : r);
  const result = ([ok, stage, summary, detail = "", where]: Reported): Result => ({ ok, stage, summary, detail: ok ? "" : detail, ...(where ? { where } : {}) });
  const restates = "a stage above failed, and their failures would only restate it";
  let ledger: Record<string, Accepted> | undefined;
  let fullRun = false;
  let manifestSafe = true;
  const manifestExtraFiles = new Set<string>();
  const collectedCitations: Citation[] = [];
  let citationDirs = 0;
  const activeValid = selectedDirs ? valid.filter(isActiveSpec) : valid;
  const activeModels = selectedDirs ? models.filter((m) => {
    const spec = specsByName.get(m.name);
    return !spec || isActiveSpec(spec);
  }) : models;
  const activeSrcFiles = selectedDirs ? srcFiles.filter((u) => selectedDirs.has(codeDirOf(u.file, dirs))) : srcFiles;
  // None is left writing into gen/ when the check goes on or returns.
  const exploreWork = new AbortController();
  const running: Promise<unknown>[] = simulations.map((s) => s.simulated);
  if (simulatedAll) {
    const end = simulatedAll;
    void Promise.allSettled(running).then(() => end(lastSimulation));
  }
  let threw = false;
  try {
    // The typechecks and the proofs read only what generation wrote, so they run while the simulations do.
    // VibeLang's compiler checks `.vibe`, `.ts` and `.tsx` as one program.
    // Each of the root and the owners is a program of its own, checked against its own gen/.
    const started = allOk && (needTypes || needProof)
      ? startTypesAndProof(
          root, memory, config, activeDirs, ownerConfigs, specs, activeModels, activeSrcFiles,
          lock.unproved, accept, proofWork.signal, proofTextsRead, observe,
          { runTypes: needTypes, runProof: needProof, frozen },
        )
      : undefined;
    if (started) for (const p of [...started.typechecks, started.proving]) running.push(p.catch(() => {}));
    await settleSimulationsAndReplay({
      root, frozen, activeDirs, ownerConfigs, simulations, replayOwners, started, needReplay, needTraces, selectedStages,
      machines, loadDomain, memory, running, report, skip,
    });

    if (!allOk) {
      const hasActiveVerify = Boolean(selectedStages?.has("verify"))
        || activeDirs.some((dir) => ownerConfigs.get(dir)?.stages.verify !== "none");
      const skippedNames = namedStages([[needTypes, "types"], [needProof, "proof"], [needVerify && hasActiveVerify, "verify"], [needTests, "tests"], [needTraces, "traces"], [needExplore, "explore"]]);
      if (skippedNames.length) skip(joinStages(skippedNames), restates);
    } else {
      if (needTypes) {
        if (!started?.anyTypes) skip("types", "disabled by vibestack config");
        else if (!await reportTypecheckResults(root, activeDirs, ownerConfigs, started.typechecks, within, report, manifestExtraFiles)) manifestSafe = false;
      }
      let domainsLoaded: Promise<void> | undefined;
      if (needTraces && allOk) {
        domainsLoaded = loadConformanceDomains(root, activeDirs, scripts, ownerConfigs, machines, loadDomain);
        running.push(domainsLoaded.catch(() => {}));
      }
      if (needProof && started) {
        const proofs = await started.proving;
        proofs.results.forEach(report);
        ledger = proofs.ledger;
      }
      if (needVerify && allOk && !await runOwnerVerifyStages(root, activeDirs, ownerConfigs, specs, modelsMap, memory, within, report, manifestExtraFiles, mode, frozen, activeSrcFiles)) manifestSafe = false;
      if (needTests || needTraces || needExplore) {
        if (!allOk) {
          skip(joinStages(namedStages([[needTests, "tests"], [needTraces, "traces"], [needExplore, "explore"]])), restates);
        } else {
          const exploreScheduler = needExplore
            ? createExploreScheduler(root, activeDirs, ownerConfigs, memory, mode, running, exploreWork.signal, observe)
            : undefined;
          const testsPromise = needTests
            ? runOwnerTestsStages({
              root, config, dirs: activeDirs, ownerConfigs, specs, memory, mode, skipTests, frozen, manifestExtraFiles,
              onCitations: (rows) => { citationDirs++; collectedCitations.push(...rows); },
              within, toResult: result, report, skip, observe,
            })
            : Promise.resolve(true);
          running.push(testsPromise.catch(() => {}));
          const tracesPromise = needTraces
            ? runTracesStage({
              root, dirs: activeDirs, scripts, ownerConfigs, machines, loadDomain, domainsLoaded, memory, wrote, mode,
              within, toResult: result, report, observe,
            })
            : Promise.resolve(true);
          running.push(tracesPromise.catch(() => {}));
          if (!await testsPromise) manifestSafe = false;
          const explorePromise = exploreScheduler?.finish();
          if (!await tracesPromise) manifestSafe = false;
          if (needExplore && !await finishExploreStage(activeDirs, explorePromise, exploreScheduler!.exploreRemembered, within, result, report, skip)) manifestSafe = false;
          if (!isFiltered) {
            fullRun = !skipTests;
            if (fullRun && (memory.wrote || memory.fresh)) collectGarbage(memory);
          }
        }
      }
    }
  } catch (error) {
    threw = true;
    throw error;
  } finally {
    if (threw) proofWork.abort();
    exploreWork.abort();
    await Promise.allSettled(running);
    if (!fullRun && !isFiltered && memory.wrote) collectGarbage(memory, true);
  }

  confirmReported();
  certifyInstallation();

  const prototypeDirs = !selectedStages || selectedStages.has("prototype") ? discoverCodeDirs(root) : undefined;
  const bindings = checkPrototype(root, prototypeDirs, specs, report);
  if (needReview) {
    reconcileReviewStage({
      root,
      specs,
      valid: activeValid,
      srcFiles: activeSrcFiles,
      dirs: activeDirs,
      lock,
      ledger,
      accept: partial ? (frozen ? "frozen" : false) : accept,
      recordable: !isFiltered && recordable, partial, frozen, records,
      allOk,
      guardSnap,
      citationDirs, bindings,
      collectedCitations,
      wrote,
      report,
      observe,
    });
  }
  if (selectedStages) {
    const omitted = CHECK_STAGES.filter((s) => s !== "model" && !selectedStages.has(s));
    if (omitted.length) skip(omitted.join(", "), "filtered by --only");
  }
  return allOk && fullRun && manifestSafe && !isFiltered
    ? buildCheckManifestMeta(root, dirs, scripts, ownerConfigs, config, manifestExtraFiles, prototypeDirs ?? [])
    : undefined;
}

async function loadConformanceDomains(
  root: string,
  dirs: string[],
  scripts: Map<string, Record<string, string>>,
  ownerConfigs: ReadonlyMap<string, ResolvedOwnerConfig>,
  machines: Map<string, Machine>,
  loadDomain: (name: string) => Promise<Machine["domain"]>,
): Promise<void> {
  const domainsNeeded = new Set<string>();
  for (const dir of dirs) {
    const dirTraces = path.join(root, dir, TRACES);
    if (fs.existsSync(dirTraces)) {
      for (const file of fs.readdirSync(dirTraces)) if (file.endsWith(".jsonl")) domainsNeeded.add(file.split(".")[0]);
    }
    for (const entryItem of resolveExternalDrivers(ownerConfigs.get(dir)?.drivers, scripts.get(dir))) {
      domainsNeeded.add(entryItem.specName);
    }
  }
  if (!domainsNeeded.size) return;
  await allDone([...domainsNeeded].map(async (name) => {
    const machine = machines.get(name);
    if (machine && !machine.domain) machine.domain = await loadDomain(name);
  }));
}

function buildCheckManifestMeta(
  root: string,
  dirs: string[],
  scripts: Map<string, Record<string, string>>,
  ownerConfigs: ReadonlyMap<string, ResolvedOwnerConfig>,
  config: ReturnType<typeof loadConfig>,
  manifestExtraFiles: Set<string>,
  prototypeDirs: readonly string[],
): CheckManifestMeta | undefined {
  for (const dir of dirs) {
    const ext = resolveExternalDrivers(ownerConfigs.get(dir)?.drivers, scripts.get(dir));
    if (ext.some((d) => !d.config || !d.config.cache)) return undefined;
  }
  const realRoot = fs.realpathSync(root);
  const workspaceDepDirs = prototypeDirs.filter((dir) => !dirs.includes(dir)).map((dir) => path.resolve(realRoot, dir));
  for (const dir of dirs) {
    workspacePackages(path.join(root, dir), (directory) => {
      if (fs.realpathSync(directory) !== realRoot) workspaceDepDirs.push(directory);
    });
  }
  const includeExplore = dirs.some((dir) => ownerConfigs.get(dir)!.stages.explore !== "skip");
  const other = includeExplore ? otherToolBuild() : undefined;
  if (other) for (const file of other.scripts) manifestExtraFiles.add(file);
  return { dirs, specConfig: config.spec, workspaceDepDirs, extraObservedFiles: [...manifestExtraFiles], includeExplore };
}

function reconcileReviewStage(ctx: {
  root: string;
  specs: Spec[];
  valid: Spec[];
  srcFiles: SrcFile[];
  dirs: string[];
  lock: ReviewLock;
  ledger: Record<string, Accepted> | undefined;
  accept: false | "frozen" | "reviews" | "unproved";
  recordable: boolean;
  partial: boolean;
  frozen: boolean;
  records: boolean;
  allOk: boolean;
  guardSnap: GuardSnapshot | undefined;
  citationDirs: number;
  bindings: readonly Citation[];
  collectedCitations: readonly Citation[];
  wrote: Map<string, string>;
  report: (r: Result) => void;
  observe?: StartPhase;
}) {
  const { root, specs, valid, srcFiles, dirs, lock, ledger, accept, recordable, frozen, records, guardSnap, citationDirs, collectedCitations, wrote, report, observe } = ctx;
  let { allOk } = ctx;
  const reviewed = observe?.("review");
  const locks = new Map(specs.map((spec) => [spec.file, lock.specs[spec.file] ?? {}]));
  const citedAt = citationLookup(root, citationDirs === dirs.length ? collectedCitations : undefined, ctx.bindings);
  const todos = valid.filter((spec) => !isStd(spec.file)).map((spec) => ({ spec, todo: pending(root, spec, specs, locks, citedAt) }));
  const contractsToDo = pendingContracts(root, srcFiles, lock);
  const removedSpecs = pendingSpecs(root, specs, lock);
  const review = (ok: boolean, summary: string, detail = "", where?: string, rules: Result["rules"] = []) => {
    allOk &&= ok;
    report({ ok, stage: "review", summary, detail, ...(where ? { where } : {}), ...(rules.length ? { rules } : {}) });
  };
  /** What a check records without a sign-off stays in its output, to be read in the diff; `accept` shows it before. */
  const recorded = (detail: string) => (accept === "reviews" ? "" : detail);
  const moves = todos.some(({ todo }) => todo.length) || contractsToDo.length > 0 || removedSpecs.length > 0 || JSON.stringify(ledger ?? lock.unproved) !== JSON.stringify(lock.unproved);
  const { checkCmd, acceptCmd } = nextStepLabelsFor(root, loadConfig(root));
  if (guardSnap && (accept || moves)) {
    try {
      if (sourcesChanged(root, guardSnap, srcFiles))
        review(false, `${SOURCES_CHANGED}; nothing was recorded`, `      Run \`${checkCmd}\` again on the files now on disk.`);
    } catch (e) {
      review(false, `${SOURCES_CHANGED}; nothing was recorded`, indent((e as Error).message));
    }
  }
  const formal = todos.every(({ todo }) => !todo.some((t) => t.status === "story has no rules" || t.status === "not formalized"));
  const record = records && allOk && formal;
  const recordExceptions = accept === "unproved" && allOk;
  if (record) {
    const nextLock = reviewedLock(root, specs, srcFiles, { ...lock, unproved: ledger ?? lock.unproved });
    if (changesLedger(root, nextLock)) {
      writeReviewLock(root, nextLock);
      wrote.set(ledgerFile(root), fs.readFileSync(ledgerFile(root), "utf8"));
    }
  }
  if (ledger && (record || recordExceptions)) {
    if (recordExceptions && !record) writeLedger(root, ledger, lock);
    const entries = (l: Record<string, Accepted | undefined>) => Object.entries(l).flatMap(([unit, a]) => (a?.unproved ?? []).map((x) => `${unit}: ${x}  [${a!.text}]`));
    const [before, after] = [entries(lock.unproved), entries(ledger)];
    const added = after.filter((x) => !before.includes(x));
    const removed = before.filter((x) => !after.includes(x));
    const line = (sign: string) => (x: string) => `    ${sign} ${x.replace(/  \[[^\]]*\]$/, "")}`;
    if (recordExceptions || removed.length) report({ ok: true, stage: "proof", summary: `${path.relative(root, ledgerFile(root))}: ${added.length} added, ${removed.length} removed`,
      detail: [...added.map(line("+")), ...removed.map(line("-"))].join("\n") });
  }
  const ledgerPath = path.relative(root, ledgerFile(root));
  const why = ctx.partial ? `a partial check cannot record reviews. Run the full \`${checkCmd}\``
    : !allOk ? "nothing was recorded: fix the stages above first"
    : !formal ? "every story needs rules and every rule a quint block before anything can be recorded"
    : !recordable ? `review before sign-off with \`${acceptCmd}\``
    : `which a check with --frozen does not record: run \`${checkCmd}\` and commit ${ledgerPath}`;
  if (ledger && !record && accept !== "unproved") {
    for (const [unit, was] of Object.entries(lock.unproved)) {
      const stillUnproved = new Set(ledger[unit]?.unproved);
      const obsolete = was.unproved.filter((x) => !stillUnproved.has(x));
      if (obsolete.length) review(false, `${ledgerPath}: ${obsolete.length} obsolete simulated-only proof exception${obsolete.length === 1 ? "" : "s"} in ${unit}, ${why}`, indent(obsolete.join("\n")), ledgerPath);
    }
  }
  const items = (todo: Pending[], heading: string, show = showPending) => {
    const shown = moved(todo);
    return todo.map((t) => "    " + show(t)).join("\n") + (shown.length ? `\n\n    ${heading}:\n${shown.join("\n")}` : "");
  };
  for (const { spec, todo } of todos) {
    if (record && todo.length) review(true, `${spec.file}: recorded as reconciled: ${todo.map(pendingKey).join("; ")}`, recorded(items(todo, "What moved, in full", showRecorded)), spec.file);
    else review(!todo.length, todo.length ? `${spec.file}: ${todo.length} item(s) to reconcile, ${why}` : `${spec.file}: prose and model reconciled for all ${spec.rules.length} rules and ${spec.stories.length} stories`,
      items(todo, "What moved, in full"), spec.file, todo.flatMap((t) => (t.rule ? [{ file: spec.file, key: t.rule.key }] : [])));
  }
  const removedList = (show: (p: Pending) => string) => removedSpecs.map((p) => "    " + show(p)).join("\n");
  if (removedSpecs.length) review(record, record ? "removed specs recorded as reconciled" : `${removedSpecs.length} removed spec(s) to reconcile, ${why}`, record ? recorded(removedList(showRecorded)) : removedList(showPending));
  const proved = srcFiles.filter((u) => u.ts || u.python).map((u) => u.file);
  for (const dir of new Set([...dirs, ...contractsToDo.map((t) => codeDirOf(t.where, dirs))])) {
    const src = `${dir}src/`;
    const todo = contractsToDo.filter((t) => codeDirOf(t.where, dirs) === dir);
    const all = proved.filter((file) => codeDirOf(file, dirs) === dir).length;
    if (record && todo.length) review(true, `${src}: recorded as reconciled: ${todo.map((t) => t.where).join("; ")}`, recorded(items(todo, "The contracts, in full", showRecorded)), src);
    else if (todo.length) review(false, `${src}: ${todo.length} contract(s) to reconcile, ${why}`, items(todo, "The contracts, in full"), src);
    else if (all) review(true, `${src}: the ${proved.some((file) => file.endsWith(".py") && codeDirOf(file, dirs) === dir) ? "source" : "//@"} contracts of all ${all} proved files reconciled`, "", src);
  }
  const drift = frozen && recordable && allOk && formal ? ledgerDrift(root, reviewedLock(root, specs, srcFiles, { ...lock, unproved: ledger ?? lock.unproved }), lock) : undefined;
  if (drift !== undefined) review(false, `${ledgerPath}: a check would rewrite it, ${why}`, indent(drift), ledgerPath);
  reviewed?.();
}

// --- init ----------------------------------------------------------------------------

/** Set up a project, preserving its content outside the marked Vibestack instructions. */
export function init(root: string, optionsOrWarn?: InitOptions | ((message: string) => void)): string[] {
  const options: InitOptions = typeof optionsOrWarn === "function" ? { warn: optionsOrWarn } : (optionsOrWarn ?? {});
  return initProject(root, options);
}


// --- new -----------------------------------------------------------------------------

/** Write a directory's index without replacing an existing specification. */
export function newSpec(root: string, name = ""): string {
  return createNewSpec(root, name, { badSpecName, specFiles, specName });
}

// --- CLI -----------------------------------------------------------------------------

/** How a check in a process of its own ended: stopped by a newer change, with its answer, or without one, as its errors say. */
type CheckRound = { kind: "stopped" } | { kind: "answered"; next: string; wrote: Map<string, string> } | { kind: "unanswered" };

/** A line of `spec check --json` from the project at `root`: a result as it is reported, the whole answer last, or neither. */
function heard(root: string, line: string): { kind: "result"; result: Parameters<typeof show>[0] } | { kind: "answer"; next: string; wrote: Map<string, string> } | { kind: "other" } {
  let said: unknown;
  try { said = JSON.parse(line); } catch { return { kind: "other" }; }
  if (!said || typeof said !== "object") return { kind: "other" };
  if ("stage" in said && typeof said.stage === "string" && "ok" in said && typeof said.ok === "boolean" && "summary" in said && typeof said.summary === "string") {
    return { kind: "result", result: { stage: said.stage, ok: said.ok, summary: said.summary, detail: "detail" in said && typeof said.detail === "string" ? said.detail : "" } };
  }
  if ("next" in said && typeof said.next === "string" && "wrote" in said && said.wrote && typeof said.wrote === "object") {
    const wrote = Object.entries(said.wrote).filter((entry): entry is [string, string] => typeof entry[1] === "string");
    return { kind: "answer", next: said.next, wrote: new Map(wrote.map(([file, text]) => [path.join(root, file), text])) };
  }
  return { kind: "other" };
}

/** `spec check --json` in a process of its own, its results shown as `spec check` shows them; `started` hears of the process, to stop it. */
function checkApart(root: string, started: (child: ChildProcess) => void): Promise<CheckRound> {
  const child = startAttached(process.execPath, [path.join(import.meta.dirname, `spec${path.extname(import.meta.filename)}`), "check", "--json", root], root, ["ignore", "pipe", "pipe"]);
  child.stderr!.pipe(process.stderr, { end: false });
  started(child);
  let answer: { next: string; wrote: Map<string, string> } | undefined;
  createInterface({ input: child.stdout! }).on("line", (line) => {
    const said = heard(root, line);
    if (said.kind === "result") console.log(show(said.result));
    else if (said.kind === "answer") answer = said;
    else console.log(line);
  });
  return new Promise((settle) => {
    child.once("error", (error) => { console.error(`the check could not be started: ${error.message}`); settle({ kind: "unanswered" }); });
    child.once("close", (_, signal) => settle(signal === "SIGTERM" ? { kind: "stopped" } : answer ? { kind: "answered", next: answer.next, wrote: answer.wrote } : { kind: "unanswered" }));
  });
}

/**
 * Generate, then check, and again whenever a file changes in the root or an owner, outside its gen/ and the directories
 * no stage reads (util.ts, `UNREAD`): a missed change would leave a stale pass on screen. Generation runs in this process,
 * which stays warm, and changes only the files whose text changed, so an application's dev server reloads those modules
 * alone; a spec that is not valid changes nothing, and the application keeps its last good modules. The check runs after
 * it in a process of its own: a change to the spec stops it and starts again from generation; any other change waits for
 * it, and one it made itself starts nothing. What is unchanged comes from the cache, as in any check. A change is what a
 * scan of the watched files finds different from the scan before: a watcher's report only makes the next scan come
 * sooner, so a report the system drops, as a busy machine's does, delays a run by one scan and never loses it.
 */
async function watch(root: string) {
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking: ChildProcess | undefined;
  let specRoot = path.join(root, "spec");
  let ledger = ledgerFile(root);
  let checkPid: number | undefined;
  /**
   * What changed since the last run began, by path, or undefined for a package that appeared, went or became one; and the
   * text the last run knew of a file: each spec file's as the run began, each file its generation wrote and each file its
   * check wrote itself. A file whose text is the one known is not a change, however often its stamp moves.
   */
  const pending = new Set<string | undefined>([undefined]);
  let known = new Map<string, string | undefined>();
  const text = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return undefined; } };
  /** Whether `file` is a temporary that a whole write (`writeWhole`) of the last check renamed into a file it wrote. */
  const ownTemporary = (file: string) => /\.tmp$/.test(file) && !fs.existsSync(file) && [...known.keys()].some((written) => file.startsWith(`${written}.${checkPid}.`));
  const changedText = (file: string) => !ownTemporary(file) && (!known.has(file) || known.get(file) !== text(file));
  const specFiles = () => { try { return fs.readdirSync(specRoot, { recursive: true, encoding: "utf8" }).map((file) => path.join(specRoot, file)); } catch { return []; } };
  const inSpec = (file: string) => {
    const rel = path.relative(specRoot, file);
    return !path.isAbsolute(rel) && rel.split(path.sep)[0] !== ".." && file !== ledger && !file.startsWith(`${ledger}.`);
  };
  /** Whether the spec changed: only that stops a check. The review ledger a check records is not the spec. A package that appeared or went is generated for, in case. */
  const respecified = () => [...pending].some((file) => file !== undefined && inSpec(file) && changedText(file));
  const matters = () => [...pending].some((file) => file === undefined || changedText(file));
  const seconds = (since: number) => ((Date.now() - since) / 1000).toFixed(1);
  const once = async () => {
    running = true;
    while (matters()) {
      const started = Date.now();
      console.log(`\n--- ${new Date().toLocaleTimeString()} ---`);
      try {
        refreshWatches();
      } catch (e) {
        console.error((e as Error).message);
        running = false;
        return;
      }
      reconcile();
      const regenerating = pending.has(undefined) || respecified();
      pending.clear();
      known = new Map(specFiles().map((file) => [file, text(file)]));
      if (regenerating) {
        try {
          const files = await regenerate(root);
          for (const file of files) known.set(file, text(file));
          console.log(`gen/: ${files.length ? `${files.length} files changed` : "unchanged"} (${seconds(started)}s)`);
        } catch (e) {
          console.log(`gen/ is unchanged: ${(e as Error).message.split("\n")[0]}`);
        }
        reconcile();
        if (respecified()) continue;
        pending.clear();
      }
      const round = await checkApart(root, (child) => { checking = child; checkPid = child.pid; });
      checking = undefined;
      if (round.kind === "stopped") {
        pending.add(undefined);
        continue;
      }
      if (round.kind === "answered") {
        for (const [file, written] of round.wrote) known.set(file, written);
        console.log(`\nnext: ${round.next}`);
      }
      reconcile();
      console.log(`(${seconds(started)}s; watching what the check reads, here and in the packages the spec names; Ctrl-C to stop)`);
    }
    pending.clear();
    running = false;
  };
  const settle = () => {
    reconcile();
    if (!running) void once();
    else if (checking && respecified()) {
      console.log("\nthe spec changed: the check stops, and starts again after gen/");
      checking.kill("SIGTERM");
      checking = undefined;
    }
  };
  let quietPolls = 0;
  const soon = () => {
    quietPolls = 0;
    clearTimeout(timer);
    timer = setTimeout(settle, 200);
  };
  // Watch each package's directories when they exist, the workspace packages they depend on whole, and the package itself for its files and for creation, replacement and atomic saves.
  type WatchMode = "container" | "directory" | "tree";
  const watched = new Map<string, { watcher: fs.FSWatcher; ino: number; mode: WatchMode }>();
  const inode = (dir: string) => { try { return fs.statSync(path.join(root, dir)).ino; } catch { return undefined; } };
  const read = (dir: string) => { try { return fs.readdirSync(path.join(root, dir || "."), { withFileTypes: true }); } catch { return []; } };
  const containers = ["apps", "packages"];
  const containerWatches = new Map<string, WatchMode>(containers.map((dir) => [dir, "container"]));
  let directWatches = new Map<string, WatchMode>([[".", "directory"], ...containerWatches]);
  let dependencyWatches = new Map<string, WatchMode>();
  let scanned = new Map<string, WatchMode>();
  const attach = (dirs: ReadonlyMap<string, WatchMode>) => {
    scanned = new Map(dirs);
    for (const dir of new Set([...dirs.keys(), ...watched.keys()])) {
      const mode = dirs.get(dir);
      const ino = mode === undefined ? undefined : inode(dir);
      const had = watched.get(dir);
      if (had && had.ino === ino && had.mode === mode) continue;
      if (had) { had.watcher.close(); watched.delete(dir); }
      if (ino === undefined || mode === undefined) continue;
      try {
        const watcher = fs.watch(path.join(root, dir), { recursive: mode === "tree" }, soon);
        watcher.on("error", () => { watcher.close(); if (watched.get(dir)?.watcher === watcher) watched.delete(dir); });
        watched.set(dir, { watcher, ino, mode });
      } catch { /* the directory was removed while attaching; its next parent event retries */ }
    }
  };
  /**
   * What the watched directories hold, by path: a file's stamp, a directory's inode where only its creation or replacement
   * counts, and in a container each directory's inode with the stamp of its package.json, a package appearing, going or
   * becoming one.
   */
  type Scan = { files: Map<string, string>; packages: Map<string, string> };
  let seen: Scan = { files: new Map(), packages: new Map() };
  const stamp = (file: string) => { try { return formatStamp(fs.lstatSync(file, { bigint: true })); } catch { return ""; } };
  const scan = (): Scan => {
    const now: Scan = { files: new Map(), packages: new Map() };
    const walk = (dir: string, whole: boolean) => {
      for (const entry of read(dir)) {
        if (UNREAD.test(entry.name) || entry.name === "gen") continue;
        const at = path.join(root, dir, entry.name);
        if (!entry.isDirectory()) now.files.set(at, stamp(at));
        else if (whole) walk(path.join(dir, entry.name), true);
        else now.files.set(at, `d:${inode(path.join(dir, entry.name))}`);
      }
    };
    for (const [dir, mode] of scanned) {
      if (mode !== "container") walk(dir, mode === "tree");
      else for (const entry of read(dir)) if (entry.isDirectory() && !UNREAD.test(entry.name) && entry.name !== "gen") {
        const at = path.join(root, dir, entry.name);
        const manifestStamp = OWNER_MANIFEST_FILES.map((m) => stamp(path.join(at, m))).join(",");
        now.packages.set(at, `${inode(path.join(dir, entry.name))}:${manifestStamp}`);
      }
    }
    return now;
  };
  /** Take what changed since the last scan as pending; whether anything did. */
  const reconcile = () => {
    const now = scan();
    let moved = false;
    for (const [before, after, file] of [[seen.files, now.files, (at: string) => at], [seen.packages, now.packages, () => undefined]] as const) {
      for (const at of new Set([...before.keys(), ...after.keys()])) {
        if (before.get(at) === after.get(at)) continue;
        pending.add(file(at));
        moved = true;
      }
    }
    seen = now;
    return moved;
  };
  const poll = () => {
    const began = process.cpuUsage();
    if (reconcile()) soon();
    else quietPolls = Math.min(quietPolls + 1, 6);
    const spent = process.cpuUsage(began);
    const baseDelay = Math.min(10_000, Math.round(1000 * Math.pow(1.5, quietPolls)));
    setTimeout(poll, Math.max(baseDelay, (spent.user + spent.system) / 20));
  };
  const realRoot = (() => { try { return fs.realpathSync(root); } catch { return path.resolve(root); } })();
  const refreshWatches = () => {
    const reached = new Map<string, WatchMode>();
    try {
      const cfg = loadConfig(root);
      const specDir = cfg.spec.dir;
      specRoot = path.join(root, specDir);
      ledger = ledgerFile(root);
      const areas = read(specDir).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      const owners = codeDirs(root);
      const candidates = areas.flatMap((area) => [...specOwnerPaths(root, area), ...specCompanionPaths(root, area)]);
      const dynamicContainers = new Set(containers);
      for (const dir of Object.values(cfg.spec.owners)) {
        const slash = dir.indexOf("/");
        if (slash > 0) dynamicContainers.add(dir.slice(0, slash));
      }
      const allContainerWatches: [string, WatchMode][] = [...dynamicContainers].sort().map((dir) => [dir, "container"]);
      const declaredOwners = new Set(Object.values(cfg.spec.owners).filter(Boolean));
      const own = (dir: string) => {
        const base = path.join(root, dir);
        const cargoMembers = cargoWorkspaceMemberDirs(base);
        return read(dir).filter((e) => {
          if (!e.isDirectory() || UNREAD.test(e.name) || e.name === "gen") return false;
          if (dir === "" && dynamicContainers.has(e.name)) return false;
          const relFromRoot = dir ? `${dir}${e.name}` : e.name;
          if (cargoMembers.has(e.name) && !declaredOwners.has(relFromRoot) && !fs.existsSync(path.join(base, e.name, specDir))) {
            return true;
          }
          return !OWNER_MANIFEST_FILES.some((m) => fs.existsSync(path.join(base, e.name, m)));
        }).map((e): [string, WatchMode] => [path.join(dir, e.name), "tree"]);
      };
      directWatches = new Map([
        ...allContainerWatches,
        ...candidates.map((dir): [string, WatchMode] => [dir, "directory"]),
        ...owners.flatMap((dir): [string, WatchMode][] => [[path.relative(root, path.join(root, dir)) || ".", "directory"], ...own(dir)]),
      ]);
      for (const ownerDir of owners) workspacePackages(path.join(root, ownerDir), (directory) => {
        const dir = path.relative(realRoot, directory);
        if (dir && dir.split(path.sep)[0] !== ".." && !path.isAbsolute(dir)) reached.set(dir, "tree");
      });
      dependencyWatches = reached;
    } catch (error) {
      dependencyWatches = new Map([...dependencyWatches, ...reached]);
      throw error;
    } finally {
      attach(new Map([...dependencyWatches, ...directWatches]));
    }
  };
  poll();
  await once();
}

async function generateFiles(root: string, output = root, ownerName?: string) {
  const generated = await withStableInstallation(async () => {
    const specs = readSpecs(root, undefined, ownerName);
    const staged = new Map<string, string>();
    const models = new Map<string, Model>();
    const heldMap = new Map<string, Held>();
    const errors: string[] = [];
    for await (const { spec, model, held, error } of generating({ root, fresh: false, used: new Set() }, specs, output, staged)) {
      if (held) heldMap.set(spec.name, held);
      if (model && !model.kind) models.set(model.name, model);
      if (!error) continue;
      if (error instanceof InstallationChanged) throw error;
      if (!ownerName) return { error: error.message.startsWith(spec.file) ? error : new Error(`${spec.file}: ${error.message}`) };
      errors.push(`${spec.file}:\n${error.message}`);
    }
    if (errors.length) return { error: new Error(errors.join("\n")) };
    const quintId = ownerName ? undefined : specs.some((s) => s.qnt) ? installedProgram(root, "quint")?.id : "none";
    return { specs, staged, models, heldMap, quintId };
  });
  if (generated.error) throw generated.error;
  return { specs: generated.specs, models: generated.models, held: generated.heldMap, written: publishGen(output, generated.staged, true, root), quintId: generated.quintId };
}

/** gen/ written from the spec under the project's lock, the root's and each owner's: the files it changed or removed. */
export async function regenerate(root: string): Promise<string[]> {
  const release = lockProject(root);
  try {
    const startedAtMs = Date.now();
    const manifestPath = path.join(cacheDirectory(root), "gen-manifest.json");
    const before = !isUnsure() ? genManifestInputs(root) : undefined;
    if (before && before.maxCtimeMs < performance.timeOrigin) {
      try {
        const saved = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { version?: number; key?: string; outputs?: { dir: string; entries: [string, string][] | null }[] };
        if (saved.version === GEN_MANIFEST_VERSION && saved.key === before.key && Array.isArray(saved.outputs)) {
          const actual = before.dirs.map((dir) => ({ dir, entries: snapshotGenDir(path.join(root, dir, "gen"), dir === "") }));
          if (sameManifestOutputs(saved.outputs, actual)) return [];
        }
      } catch { /* manifest absent or unreadable */ }
    }
    const { specs, models, held, written, quintId } = await generateFiles(root);
    const changed = [
      ...written,
      ...mirrorGen(root, specs, undefined, undefined, models),
      ...await emitTargetOwners(root, specs, models, undefined, held),
    ];
    if (before && quintId && !isUnsure()) writeGenManifest(root, before.key, startedAtMs);
    return changed;
  } finally {
    release();
  }
}

async function generateOwner(root: string, name: string) {
  const specDir = loadConfig(root).spec.dir;
  const ownerDir = badSpecName(name) ? undefined : owner(root, `${specDir}/${name}/`);
  if (!ownerDir) throw new Error(`${name}: no package owns ${specDir}/${name}/`);
  const release = lockProject(root);
  try {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-owner-gen-"));
    try {
      const { specs, models, held } = await generateFiles(root, scratch, name);
      mirrorGen(root, specs, { scratch, ownerDirs: areaDirs(root, `${specDir}/${name}/`).map((dir) => `${dir}/`) }, undefined, models);
      await emitTargetOwners(root, specs, models, { ownerDir: `${ownerDir}/` }, held);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  } finally {
    release();
  }
}

export interface ParsedCheckArgs {
  readonly dir?: string;
  readonly json: boolean;
  readonly nightly: boolean;
  readonly frozen: boolean;
  readonly timings: boolean;
  readonly skipTests: boolean;
  readonly only: readonly string[];
}

export function parseCheckArgs(args: readonly string[]): ParsedCheckArgs {
  let dir: string | undefined;
  let json = false;
  let nightly = false;
  let frozen = false;
  let timings = false;
  let skipTests = false;
  const only: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") json = true;
    else if (arg === "--nightly") nightly = true;
    else if (arg === "--frozen") frozen = true;
    else if (arg === "--timings") timings = true;
    else if (arg === "--skip-tests") skipTests = true;
    else if (arg === "--only" || arg.startsWith("--only=")) {
      const raw = arg === "--only" ? args[++i] : arg.slice("--only=".length);
      if (!raw || (arg === "--only" && raw.startsWith("-"))) {
        throw new CliUsageError("check: --only requires a comma-separated list of stage or owner names");
      }
      const tokens = raw.split(",").map((part) => part.trim());
      if (tokens.some((t) => !t)) {
        throw new CliUsageError(`check: --only contains an empty target in "${raw}"`);
      }
      only.push(...tokens);
    } else if (!arg.startsWith("-") && !dir) {
      dir = arg;
    } else {
      throw new CliUsageError(`check: unexpected argument ${arg}`);
    }
  }
  return { dir, json, nightly, frozen, timings, skipTests, only };
}

/** The `spec` command, on `process.argv`. */
export async function main(argv = process.argv.slice(2)) {
  let root = process.cwd();
  let [command, ...args] = argv;
  if (command && !["tasks", "create", "stories", "tokens", "emulate", "qa"].includes(command)) {
    const sep = args.indexOf("--");
    if (sep >= 0) args.splice(sep, 1);
  }
  const skipGenOnPack = args[1] === "--skip-gen-on-pack";
  const installTasks = args.slice(skipGenOnPack ? 2 : 1);
  const installing = command === "gen" && args[0] === "--install" && installTasks.every((task) => /^(?:[\w@./-]+|\/\/)#[\w.:-]+$/.test(task));
  const fits = (given: string[], allowed: string[][]) => allowed.some((a) => a.length === given.length && a.every((x, i) => x === "*" || x === given[i]));
  const takes = (...allowed: string[][]) => fits(args, allowed);
  const streamed: Result[] = [];
  try {
    if (Number(process.versions.node.split(".")[0]) < NODE) throw new Error(`spec needs Node ${NODE} or later; this is Node ${process.versions.node}`);
    if (installing) {
      const hosted = process.env.GITHUB_ACTIONS === "true";
      const job = hosted ? process.env.GITHUB_JOB : undefined;
      const fixture = job === "vibestack-fixture-selftests";
      const preparing = process.env.npm_lifecycle_event === "prepare";
      const skipPrepare = preparing && process.env.VIBESTACK_SKIP_PREPARE === "1";
      const precomputeInstall = preparing && job === "vibestack-precompute-simulations" && process.env.npm_command === "install"
        && process.env.GITHUB_WORKSPACE === root
        && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`);
      const prerequisites = precomputeInstall || skipPrepare ? [] : installTasks.filter((task) => !fixture || task.endsWith("#build"));
      if (prerequisites.length) {
        const code = await runTasks(root, prerequisites);
        if (code !== 0) { process.exitCode = code ?? 1; return; }
      }
      const packingTools = preparing && skipGenOnPack && process.env.npm_command === "pack";
      const nightlyCheck = preparing && hosted && process.env.npm_command === "install"
        && process.env.GITHUB_JOB === "vibestack-nightly-check" && process.env.GITHUB_WORKSPACE === root
        && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/fuzz.yml@`);
      if (fixture || precomputeInstall || skipPrepare || packingTools || nightlyCheck) return;
      const genTarget = !fs.existsSync(path.join(root, "spec")) && fs.existsSync(path.join(root, "template", "spec")) ? ["template"] : [];
      [command, ...args] = hosted ? ["tasks", "//#gen"] : ["gen", "--if-valid", ...genTarget];
    }
    if (command === "gen" && args[0] === "--owner" && (args.length === 2 || args.length === 3)) {
      await generateOwner(args[2] === undefined ? root : projectRoot(args[2]), args[1]);
      return;
    }
    const options: Record<string, string[]> = {
      gen: ["--if-valid"],
      accept: ["unproved", "--timings"],
      watch: [],
      link: [],
      doctor: ["--install-dafny", "--install", "--json"],
      cache: ["why", "--json"],
      explore: ["--nightly"],
    };
    if (Object.hasOwn(options, command)) {
      const directories = args.filter((arg) => !options[command].includes(arg));
      if (directories.length === 1 && !directories[0].startsWith("-")) {
        root = projectRoot(directories[0]);
        args.splice(args.indexOf(directories[0]), 1);
      }
    }
    if ((command === "--help" || command === "-h") && takes([])) console.log(USAGE);
    else if (command === "tasks") {
      const code = await runTasks(root, args);
      if (installing && code) console.log("note: gen/ was not generated; `pnpm check` says why");
      else process.exitCode = code ?? 1;
    } else if (command === "gen" && takes([], ["--if-valid"])) {
      // --if-valid is for `pnpm install`: a spec in the middle of an edit, or a check running, must not make installing fail.
      try {
        await regenerate(root);
      } catch (e) {
        if (!args.length) throw e;
        console.log(`note: gen/ was not generated (${(e as Error).message.split("\n")[0]}); \`pnpm check\` says why`);
      }
    } else if (command === "accept" && takes([], ["--timings"]) && !loadConfig(root).signOff) {
      const { checkCmd, acceptCmd } = nextStepLabelsFor(root, loadConfig(root));
      console.log(`sign-off is off for this project: \`${checkCmd}\` records the review once every other stage passes, so there is nothing to accept. Set "signOff": true in the project's configuration (vibestack.json, or "vibestack" in package.json) to sign off each review with \`${acceptCmd}\`.\n\nnext: run \`${checkCmd}\` now`);
    } else if (command === "check" || (command === "accept" && takes([], ["unproved"], ["--timings"], ["unproved", "--timings"], ["--timings", "unproved"]))) {
      const parsedCheck = command === "check" ? parseCheckArgs(args) : undefined;
      const targetRoot = parsedCheck?.dir ? projectRoot(parsedCheck.dir) : root;
      const json = parsedCheck ? parsedCheck.json : false;
      const timings = parsedCheck ? parsedCheck.timings : args.includes("--timings");
      const accept = parsedCheck ? (parsedCheck.frozen && "frozen") : (args.includes("unproved") ? "unproved" : "reviews");
      const checkMode: TestProfile = parsedCheck?.nightly ? "nightly" : "normal";
      const checkOpts = parsedCheck && (parsedCheck.only.length || parsedCheck.skipTests)
        ? {
          ...(parsedCheck.only.length ? { only: parsedCheck.only } : {}),
          ...(parsedCheck.skipTests ? { skipTests: true } : {}),
        }
        : undefined;
      let finishTimings: (() => string) | undefined = timings ? startPhaseTimings() : undefined;
      try {
        const { ok, results, next: action, wrote } = await check(
          targetRoot,
          accept,
          (r) => {
            if (json) streamed.push(r);
            console.log(json ? JSON.stringify(r) : show(r));
          },
          checkMode,
          checkOpts,
        );
        const next = parsedCheck?.dir && action !== "all green" && targetRoot !== process.cwd()
          ? `${action}. Run commands from ${JSON.stringify(parsedCheck.dir)}`
          : action;
        console.log(json ? JSON.stringify({ ok, results, next, wrote: Object.fromEntries([...wrote].map(([file, text]) => [path.relative(targetRoot, file), text])) }) : `\nnext: ${next}`);
        if (finishTimings) {
          const summary = finishTimings();
          finishTimings = undefined;
          if (summary) (json ? console.error : console.log)(summary);
        }
        process.exitCode = ok ? 0 : 1;
      } finally {
        finishTimings?.();
      }
    } else if (command === "init") {
      const { dir, options: initOpts } = parseInitArgs(args);
      const targetRoot = dir ? projectRoot(dir) : root;
      const done = initProject(targetRoot, initOpts);
      console.log(done.length ? `added: ${done.join(", ")}` : "nothing to add: everything is already there");
    } else if (command === "link" && takes([])) {
      let noted = false;
      const linked = linkAgents(root, (message) => { noted = true; console.warn(`note: ${message}`); });
      console.log(linked.length ? `linked: ${linked.join(", ")}` : noted ? "no links changed: see the notes above for those left alone" : "links are already up to date");
    } else if (command === "upgrade") {
      const upgradeOpts = parseUpgradeArgs(args);
      const summary = await upgradeProject(root, upgradeOpts);
      if (!summary.handedOff) console.log(formatUpgradeResult(summary));
      if (summary.doctor && !summary.doctor.ok) process.exitCode = 1;
    } else if (command === "doctor" && args.every((arg) => arg === "--install-dafny" || arg === "--install" || arg === "--json") && !(args.includes("--install") && args.includes("--install-dafny"))) {
      const report = await doctor(root, { install: args.includes("--install") ? "all" : args.includes("--install-dafny") ? "dafny" : "none" });
      console.log(args.includes("--json") ? JSON.stringify(report) : formatDoctorReport(report));
      process.exitCode = report.ok ? 0 : 1;
    } else if (command === "cache" && args[0] === "why" && args.slice(1).every((arg) => arg === "--json")) {
      const explained = explainMisses(root);
      console.log(args.includes("--json") ? JSON.stringify(explained) : showMisses(explained));
    } else if (command === "conformance" && args.every((arg) => arg === "--nightly" || !arg.startsWith("-"))) {
      const nightly = args.includes("--nightly");
      const [moduleName, extra] = args.filter((arg) => arg !== "--nightly");
      if (extra !== undefined) throw new CliUsageError("conformance: expected at most one module");
      const ok = await runConformanceCommand(root, moduleName, nightly ? "nightly" : "normal", lockProject);
      process.exitCode = ok ? 0 : 1;
    } else if (command === "explore" && takes([], ["--nightly"])) {
      const ok = await runExploreCommand(root, args.includes("--nightly") ? "nightly" : "normal", lockProject);
      process.exitCode = ok ? 0 : 1;
    } else if (command === "worktrees") {
      process.exitCode = await worktreesCommand(root, args);
    } else if (command === "clean") {
      process.exitCode = await cleanCommand(root, args);
    } else if (command === "ci") {
      process.exitCode = await runCiCommand(root, args, prepareSimulationReceipts, prepareProofReceipts);
    } else if (command === "create") {
      launchCreate(root, args);
    } else if (command === "watch" && takes([])) {
      await watch(root);
    } else if (command === "studio" && fits(args.filter((arg) => arg !== "--open"), [[], ["*"], ["--port", "*"], ["*", "--port", "*"]])) {
      launchStudio(root, args);
    } else if (command === "stories" || command === "tokens") {
      // Each is a command line of its own, reading its arguments after its name (stories/cli.ts, design/cli.ts).
      process.argv.splice(2, 1);
      await (command === "stories" ? import("./stories/cli.ts") : import("./design/cli.ts"));
    } else if (command === "emulate") {
      process.exitCode = await (await import("./emulate/cli.ts")).runEmulateCommand(args, root);
    } else if (command === "qa") {
      process.exitCode = await (await import("./qa/cli.ts")).runQaCommand(args, root);
    } else if (command === "compare") {
      process.exitCode = await (await import("./compare.ts")).runCompareCommand(args, root);
    } else if (command === "mutate") {
      process.exitCode = await (await import("./mutate.ts")).runMutateCommand(args, root);
    } else if (command === "package") {
      process.exitCode = await (await import("./package.ts")).runPackageCommand(args, root);
    } else if (command === "tests" && takes([], ["*"])) {
      await (await import("./testing/generate.ts")).main(args[0]);
    } else if (command === "new" && takes([], ["*"])) {
      console.log(`wrote ${newSpec(root, args[0])}; run \`${nextStepLabelsFor(root, loadConfig(root)).checkCmd}\``);
    } else {
      console.error(USAGE);
      process.exitCode = 2;
    }
  } catch (e) {
    const summary = e instanceof Error ? e.message : String(e);
    if (command === "check" && !(e instanceof InstallationChanged)) {
      const next = e instanceof CliUsageError ? "correct the arguments using `vibestack --help` and rerun the check"
        : summary.startsWith("another check or accept") ? "wait for the running check to finish, then retry the same command. Leave the project lock untouched"
        : summary.startsWith("a test script cannot") ? "remove the nested check from the test script and run the full check once from the project root"
        : "fix the reported setup or execution error and rerun the same check. No complete result was produced";
      if (args.includes("--json")) {
        const failure = { ok: false, stage: "check", summary, detail: "" };
        console.log(JSON.stringify(failure));
        console.log(JSON.stringify({ ok: false, results: [...streamed, failure], next, wrote: {} }));
      } else console.error(`${summary}\n\nnext: ${next}`);
    } else console.error(summary);
    process.exitCode = e instanceof CliUsageError ? 2 : 1;
  }
}
