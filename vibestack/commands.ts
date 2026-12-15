import { createHash } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { installChromium, prepareChromiumShell } from "./chromium.ts";
import { cacheDirectory, loadConfig, ownerConfigFor } from "./config.ts";
import { conformance, type Machine } from "./conform.ts";
import { explore } from "./explore.ts";
import { readSpecs } from "./parse.ts";
import { entry, openCache, remembered, withStableInstallation, type Memory } from "./cache.ts";
import { depotPaths, type Depot } from "./remote/depot.ts";
import { platformClass, type PackRemote } from "./remote/packs.ts";
import { harvest, pullPool, seedPool } from "./remote/warm.ts";
import { findBin, onPath, startAttached } from "./run.ts";
import { simulation, type Simulation } from "./simulate.ts";
import { getTarget } from "./targets/index.ts";
import { profile, type TestProfile } from "./testing/profile.ts";
import { holding, type Held } from "./kinds.ts";
import { emitTargetOwners, generated, instantiated, mirrorGen, publishGen, typecheckAll } from "./units.ts";
import { resolvePackageAssets } from "./skill-links.ts";
import { type ReleasePackage, versionedReleaseTarballUrl } from "./upgrade.ts";
import { allDone, codeDirs, fileDigest, manifest, packageScripts, writeTypecheckReceipt, type Reported } from "./util.ts";
import type { Model } from "./gen.ts";
import type { Spec } from "./parse.ts";

export interface CommandResult {
  ok: boolean;
  stage: string;
  summary: string;
  detail: string;
  where?: string;
}

export interface SimulationPrepFn {
  (root: string, specs: Spec[], targets: readonly string[], seedParent: string): Promise<{
    results: CommandResult[];
    seedDirectory?: string;
    partialDirectory?: string;
  }>;
}

const formatResult = ({ ok, stage, summary, detail }: CommandResult) =>
  `${stage === "skipped" ? "-" : ok ? "✓" : "✗"} ${stage.padEnd(9)} ${summary}${detail ? "\n" + detail.trimEnd() : ""}`;

const toCommandResult = (dir: string, [ok, stage, summary, detail = "", where]: Reported): CommandResult => ({
  ok,
  stage,
  summary: dir ? `${dir.slice(0, -1)}: ${summary}` : summary,
  detail: ok ? "" : detail,
  ...(dir ? { where: dir.slice(0, -1) } : where ? { where } : {}),
});

interface PhaseEvent {
  root: string;
  phase: string;
  event: "start" | "end";
  elapsedMs: number;
}

/** A phase duration from two elapsed readings, or nothing when either reading is not a finite number. */
export function phaseDurationMs(began: number, elapsed: number): number | undefined {
  return Number.isFinite(began) && Number.isFinite(elapsed) ? Math.max(0, elapsed - began) : undefined;
}

export function startPhaseTimings(): () => string {
  const starts = new Map<string, number>();
  const durations = new Map<string, { startMs: number; durationMs: number }>();
  const handler = (message: unknown) => {
    const evt = message as PhaseEvent;
    if (!evt || typeof evt.phase !== "string" || !Number.isFinite(evt.elapsedMs)) return;
    if (evt.event === "start") {
      starts.set(evt.phase, evt.elapsedMs);
    } else if (evt.event === "end") {
      const began = starts.get(evt.phase) ?? evt.elapsedMs;
      const durationMs = phaseDurationMs(began, evt.elapsedMs);
      if (durationMs !== undefined) durations.set(evt.phase, { startMs: began, durationMs });
    }
  };
  subscribe("vibestack:check:phase", handler);
  return () => {
    unsubscribe("vibestack:check:phase", handler);
    if (!durations.size) return "";
    const rows = [...durations.entries()]
      .sort(([, a], [, b]) => a.startMs - b.startMs)
      .map(([phase, { durationMs }]) => `  ${phase.padEnd(12)} ${(durationMs / 1000).toFixed(2)}s`);
    return `\ntimings:\n${rows.join("\n")}`;
  };
}

async function runLockedCommand(
  root: string,
  mode: TestProfile,
  lockProject: ((root: string, cache?: string) => () => void) | undefined,
  run: (memory: Memory, cache: string) => Promise<CommandResult[]>,
): Promise<CommandResult[]> {
  const cache = openCache(root);
  const release = lockProject ? lockProject(root, cache) : () => {};
  try {
    return await withStableInstallation(() => run({ root, fresh: mode === "nightly", used: new Set() }, cache));
  } finally {
    release();
  }
}

async function mapCodeDirs(root: string, run: (dir: string) => Promise<Reported[]>): Promise<CommandResult[]> {
  const dirs = codeDirs(root);
  const allRows = await allDone(dirs.map(run));
  return dirs.flatMap((dir, i) => allRows[i].map((r) => toCommandResult(dir, r)));
}

export async function runConformanceCommand(root: string, moduleName?: string, mode: TestProfile = "normal", lockProject?: (root: string, cache?: string) => () => void): Promise<boolean> {
  const specs = readSpecs(root);
  const { seed } = profile(mode);
  const results = await runLockedCommand(root, mode, lockProject, async (memory, cache) => {
    const machines = new Map<string, Machine>();
    const attemptResults: CommandResult[] = [];
    const loaded = fs.mkdtempSync(path.join(cache, "conformance-"));
    try {
      const models = new Map<string, Model>();
      const heldMap = new Map<string, Held>();
      const staged = new Map<string, string>();
      const typed = typecheckAll(memory, specs, root, staged);
      const started: { model: Model; domain: any; simulated: Promise<Simulation> }[] = [];
      fs.writeFileSync(path.join(loaded, "package.json"), '{"type":"module"}\n');
      for (const spec of specs) {
        const ir = await typed.get(spec.name)!;
        const generatedModel = generated(root, spec, ir, models, staged);
        const kinds = new Map([...models.values()].flatMap((m) => (m.kind ? [[m.name, m.kind] as const] : [])));
        let model = generatedModel;
        if (spec.instances.length) {
          const held = await holding(memory, spec, specs, generatedModel, kinds);
          heldMap.set(spec.name, held);
          model = instantiated(root, spec, generatedModel, held, staged);
        }
        models.set(spec.name, model);
        const file = path.join(loaded, `${spec.name}.ts`);
        fs.writeFileSync(file, model.ts);
        if (moduleName && spec.name !== moduleName) continue;
        if (!model.stateType || !model.transitions.length) continue;
        const domain = await import(pathToFileURL(file).href);
        const simulated = simulation(memory, spec, specs, model, domain, seed);
        simulated.catch(() => {});
        started.push({ model, domain, simulated });
      }
      publishGen(root, staged, false);
      mirrorGen(root, specs, undefined, staged, models);
      await emitTargetOwners(root, specs, models, undefined, heldMap);
      const settled = await allDone(started.map((s) => s.simulated));
      for (let i = 0; i < started.length; i++) {
        const { model, domain } = started[i];
        const sim = settled[i];
        if (sim.tested) machines.set(model.name, { domain, model, found: sim.tested });
        for (const row of sim.said) {
          if (!row.ok) attemptResults.push(row);
        }
      }
      if (moduleName && !machines.has(moduleName)) {
        const known = [...models.keys()].join(", ");
        throw new Error(`no simulatable state machine named "${moduleName}" (available: ${known || "none"})`);
      }
      const wrote = new Map<string, string>();
      attemptResults.push(...await mapCodeDirs(root, (dir) => {
        const ownerCfg = ownerConfigFor(root, dir);
        const backend = getTarget(ownerCfg.lang);
        return conformance(
          path.join(root, dir),
          machines,
          packageScripts(path.join(root, dir)),
          (key, ran, keep) => remembered(memory, entry(root, "traces", dir, { inputs: key }), ran, keep),
          wrote,
          mode,
          {
            owner: ownerCfg,
            inputFingerprint: backend?.inputFingerprint
              ? (kind, m) => backend.inputFingerprint!(path.join(root, dir), kind, m)
              : undefined,
          },
        );
      }));
      return attemptResults;
    } finally {
      fs.rmSync(loaded, { recursive: true, force: true });
    }
  });

  for (const r of results) console.log(formatResult(r));
  return results.every((r) => r.ok);
}

export async function runExploreCommand(root: string, mode: TestProfile = "normal", lockProject?: (root: string, cache?: string) => () => void): Promise<boolean> {
  const results = await runLockedCommand(root, mode, lockProject, (memory) =>
    mapCodeDirs(root, (dir) => {
      const ownerCfg = ownerConfigFor(root, dir);
      if (ownerCfg.stages.explore === "skip") return Promise.resolve([]);
      return explore(
        path.join(root, dir),
        (key, ran, keep) => remembered(memory, entry(root, "explore", dir, { inputs: key }), ran, keep),
        mode,
        root,
        { owner: ownerCfg },
      );
    }));

  if (!results.length) {
    console.log("- explore   no explorable pages found");
    return true;
  }
  for (const r of results) console.log(formatResult(r));
  return results.every((r) => r.ok);
}

function readFlag(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) {
      const next = args[i + 1];
      if (next === undefined || (next.startsWith("--") && next.length > 2)) {
        throw new Error(`flag ${flag} requires a value`);
      }
      return next;
    }
    if (args[i].startsWith(`${flag}=`)) {
      const value = args[i].slice(flag.length + 1);
      if (!value) throw new Error(`flag ${flag} requires a value`);
      return value;
    }
  }
  return undefined;
}

function parseShardWeights(file: string): Record<string, number> {
  const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${file}: shard weights must be a JSON object mapping spec names or paths to positive numbers`);
  }
  const weights: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw new Error(`${file}: weight for "${key}" must be a positive finite number`);
    }
    weights[key] = value;
  }
  return weights;
}

function isLikelySimulatable(spec: Spec): boolean {
  return spec.rules.some((r) => /\b(?:pure\s+def|def|pure\s+val\s+initial|val\s+initial)\b/.test(r.code));
}

function specShardWeight(spec: Spec, weights?: Readonly<Record<string, number>>): number {
  const configured = weights?.[spec.name] ?? weights?.[spec.file];
  if (configured !== undefined) return configured;
  if (!isLikelySimulatable(spec)) return 0;
  return Math.max(1, spec.rules.length * 2 + spec.imports.length + Math.ceil(spec.qnt.split("\n").length / 40));
}

function assignWeightedShard(
  specs: readonly Spec[],
  shard: number,
  shards: number,
  weightFn: (spec: Spec) => number,
): { readonly modules: string[]; readonly estimatedWeight: number } {
  const bins = Array.from({ length: shards }, () => ({ weight: 0, specs: [] as Spec[] }));
  const weightOf = new Map(specs.map((spec) => [spec, weightFn(spec)]));
  const ordered = [...specs].sort(
    (a, b) => (weightOf.get(b)! - weightOf.get(a)!)
      || a.file.localeCompare(b.file, "en")
      || a.name.localeCompare(b.name, "en"),
  );
  for (const spec of ordered) {
    let target = bins[0]!;
    for (let i = 1; i < bins.length; i++) {
      if (bins[i]!.weight < target.weight) target = bins[i]!;
    }
    target.weight += weightOf.get(spec)!;
    target.specs.push(spec);
  }
  const chosen = bins[shard - 1]!;
  return {
    modules: chosen.specs.map(({ name }) => name),
    estimatedWeight: Number(chosen.weight.toFixed(2)),
  };
}

function parseShardCli(root: string, args: string[]): { shard: number; shards: number; weights?: Record<string, number>; listOnly: boolean; outParent: string; githubOutput?: string } {
  const shard = Number(readFlag(args, "--shard") ?? process.env.SHARD ?? "1");
  const shards = Number(readFlag(args, "--shards") ?? process.env.SHARDS ?? "1");
  if (!Number.isInteger(shard) || !Number.isInteger(shards) || shard < 1 || shards < 1 || shard > shards) {
    throw new Error(`invalid shard parameters: shard=${shard}, shards=${shards}`);
  }
  const weightsArg = readFlag(args, "--weights");
  const weights = weightsArg ? parseShardWeights(path.resolve(root, weightsArg)) : undefined;
  const listOnly = args.includes("--list");
  const outParent = path.resolve(root, readFlag(args, "--out") ?? process.env.RUNNER_TEMP ?? os.tmpdir());
  const githubOutput = readFlag(args, "--github-output") ?? process.env.GITHUB_OUTPUT;
  return { shard, shards, weights, listOnly, outParent, githubOutput };
}

const assignSimulationShard = (specs: readonly Spec[], shard: number, shards: number, weights?: Readonly<Record<string, number>>) =>
  assignWeightedShard(specs, shard, shards, (spec) => specShardWeight(spec, weights));

function printShardListing(shard: number, shards: number, totalSpecs: number, assignment: { readonly modules: string[]; readonly estimatedWeight: number }): number {
  console.log(JSON.stringify({ shard, shards, totalSpecs, estimatedWeight: assignment.estimatedWeight, modules: assignment.modules }));
  return 0;
}

async function runCiPrecomputeSimulations(root: string, args: string[], prepareSimulationReceipts: SimulationPrepFn): Promise<number> {
  const { shard, shards, weights, listOnly, outParent, githubOutput } = parseShardCli(root, args);
  const specs = readSpecs(root);
  const assignment = assignSimulationShard(specs, shard, shards, weights);
  if (listOnly) return printShardListing(shard, shards, specs.length, assignment);

  const cacheDir = cacheDirectory(root);
  const aggregate = (name: string) => /^simulate-[a-f0-9]{24}\.json\.(?:zst|gz)$/.test(name);
  const listSimulations = () => fs.existsSync(cacheDir)
    ? fs.globSync("simulate-*.json.*", { cwd: cacheDir })
      .filter((name) => aggregate(name) && fs.lstatSync(path.join(cacheDir, name)).isFile())
    : [];

  const restored = new Map<string, string>();
  for (const name of listSimulations()) {
    try { restored.set(name, fileDigest(path.join(cacheDir, name))); } catch { /* ignore unreadable */ }
  }

  const names = assignment.modules;
  fs.mkdirSync(outParent, { recursive: true });
  const { results, seedDirectory, partialDirectory } = await prepareSimulationReceipts(root, specs, names, outParent);
  const checkpoint = seedDirectory ?? partialDirectory;
  let transfer = checkpoint ?? fs.mkdtempSync(path.join(outParent, "simulation-delta-"));

  if (!checkpoint) {
    for (const name of listSimulations()) {
      if (!restored.has(name)) fs.copyFileSync(path.join(cacheDir, name), path.join(transfer, name));
    }
  } else if (process.env.CACHE_PREFIX && githubOutput) {
    const contents = fs.readdirSync(checkpoint).sort().map((name) => [name, fileDigest(path.join(checkpoint, name))]);
    if (contents.some(([name, hash]) => aggregate(name) && restored.get(name) !== hash)) {
      const fingerprint = createHash("sha256").update(JSON.stringify(contents)).digest("hex");
      const prefix = `${process.env.CACHE_PREFIX}${fingerprint}-`;
      if (!(process.env.RESTORED_KEY ?? "").startsWith(prefix)) {
        const key = `${prefix}${process.env.GITHUB_RUN_ID ?? "0"}-${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`;
        const staged = path.join(outParent, "cached-simulation-receipts");
        let stagedOk = false;
        try {
          if (path.resolve(checkpoint) !== path.resolve(staged)) {
            fs.rmSync(staged, { recursive: true, force: true });
            fs.renameSync(checkpoint, staged);
            if (path.basename(checkpoint) === "seed") fs.rmSync(path.dirname(checkpoint), { recursive: true, force: true });
          }
          transfer = staged;
          stagedOk = true;
        } catch (error) {
          console.log(`::warning::Could not stage the simulation cache: ${(error as Error).message}`);
        }
        if (stagedOk) {
          try {
            fs.appendFileSync(githubOutput, `cache-key=${key}\ncache-prefix=${prefix}\n`);
          } catch (error) {
            console.log(`::warning::Could not write simulation cache outputs: ${(error as Error).message}`);
          }
        }
      }
    }
  }

  if (githubOutput) fs.appendFileSync(githubOutput, `directory=${transfer}\n`);
  const failed = results.filter(({ ok }) => !ok);
  for (const row of failed) console.log(formatResult(row));
  const kind = seedDirectory ? "complete seed" : partialDirectory ? "partial seed" : "new aggregate";
  console.log(`shard ${shard} of ${shards}: ${names.length} specs, ${results.length} results, ${fs.readdirSync(transfer).length} ${kind} entries, ${failed.length} failed`);
  return failed.length ? 1 : 0;
}

export interface ProofPrepFn {
  (root: string, specs: Spec[], targets: readonly string[], seedParent: string): Promise<{
    results: CommandResult[];
    seedDirectory?: string;
    partialDirectory?: string;
  }>;
}

export interface CiCacheSyncOptions {
  readonly root: string;
  readonly action: "pull" | "push";
  readonly apiUrl: string;
  readonly token: string;
  readonly slug?: string;
  readonly repoKey: string;
  readonly timeoutMs?: number;
  readonly depotRoot?: string;
}

export interface CiCacheSyncResult {
  readonly action: "pull" | "push";
  readonly repoKey: string;
  readonly seeded: number;
  readonly harvested: number;
  readonly pulled: number;
  readonly pulledBytes: number;
  readonly pushed: number;
  readonly pushedBytes: number;
  readonly landed: number;
  readonly rejected: number;
  readonly merged: number;
  readonly trouble: string | null;
}

export async function syncSpecCacheRemote(options: CiCacheSyncOptions): Promise<CiCacheSyncResult> {
  const { root, action, apiUrl, token, slug, repoKey } = options;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const depotDir = options.depotRoot ?? path.join(root, ".cache", "spec-cache-depot");
  fs.mkdirSync(depotDir, { recursive: true });
  const depot: Depot = { root: depotDir, store: "copied" };
  const paths = depotPaths(depot, repoKey);
  fs.mkdirSync(paths.pool, { recursive: true });
  const remote: PackRemote = { apiUrl, token, mode: action === "push" ? "rw" : "r", ...(slug ? { slug } : {}) };
  const nodeVersion = process.versions.node.split(".")[0]!;
  let harvested = 0;
  let seeded = 0;
  if (action === "push") {
    harvested = await harvest(paths, root, depot.store, "rw");
  }
  const totals = await pullPool(
    { depot, repoKey, node: nodeVersion, packs: remote },
    new Promise<never>(() => {}),
    timeoutMs,
  );
  if (action === "pull") {
    seeded = seedPool(paths.pool, root, depot.store);
  }
  return {
    action,
    repoKey,
    seeded,
    harvested,
    pulled: totals.pulled,
    pulledBytes: totals.pulledBytes,
    pushed: totals.pushed,
    pushedBytes: totals.pushedBytes,
    landed: totals.landed,
    rejected: totals.rejected,
    merged: totals.merged,
    trouble: totals.trouble,
  };
}

function resolveRemoteCacheConfig(root: string, args: string[]): { apiUrl?: string; token?: string; slug?: string; repoKey: string } {
  let apiUrl = readFlag(args, "--api") ?? process.env.TURBO_API;
  let token = readFlag(args, "--token") ?? process.env.TURBO_TOKEN;
  const slug = readFlag(args, "--team") ?? process.env.TURBO_TEAM ?? "vibestack";
  if (!apiUrl) {
    for (const candidate of [path.join(root, "turbo.json"), path.join(root, ".turbo", "config.json")]) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as { remoteCache?: { apiUrl?: unknown }; apiurl?: unknown };
        if (typeof parsed.remoteCache?.apiUrl === "string" && parsed.remoteCache.apiUrl) { apiUrl = parsed.remoteCache.apiUrl; break; }
        if (typeof parsed.apiurl === "string" && parsed.apiurl) { apiUrl = parsed.apiurl; break; }
      } catch { /* try next */ }
    }
  }
  if (!token) {
    const credsPath = path.join(os.homedir(), ".config", "vibestack", "turbo-cache.json");
    try {
      const creds = JSON.parse(fs.readFileSync(credsPath, "utf8")) as { apiUrl?: string; writeToken?: string; boxToken?: string };
      if (!apiUrl && typeof creds.apiUrl === "string") apiUrl = creds.apiUrl;
      if (apiUrl && creds.apiUrl === apiUrl) token = creds.writeToken ?? creds.boxToken;
    } catch { /* no local credentials */ }
  }
  const pkgName = (() => { try { return manifest(root).name; } catch { return undefined; } })();
  const repoKey = readFlag(args, "--repo-key")
    ?? process.env.VIBESTACK_CACHE_REPO_KEY
    ?? process.env.GITHUB_REPOSITORY
    ?? (typeof pkgName === "string" && pkgName ? pkgName : path.basename(root));
  return { apiUrl, token, slug, repoKey };
}

async function runCiCache(root: string, args: string[]): Promise<number> {
  const [action, ...rest] = args;
  if (action !== "pull" && action !== "push") {
    throw new Error("usage: spec ci cache <pull|push> [--api <url>] [--token <token>] [--team <slug>] [--repo-key <key>] [--timeout <sec>] [--json]");
  }
  const json = rest.includes("--json");
  const timeoutArg = readFlag(rest, "--timeout");
  let timeoutMs = 120_000;
  if (timeoutArg !== undefined) {
    const parsedTimeout = Number(timeoutArg);
    if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) throw new Error(`invalid --timeout: ${timeoutArg}`);
    timeoutMs = parsedTimeout * 1000;
  }
  const { apiUrl, token, slug, repoKey } = resolveRemoteCacheConfig(root, rest);
  if (!apiUrl || !token) {
    const reason = !apiUrl ? "TURBO_API (or turbo.json remoteCache.apiUrl) is not configured" : "TURBO_TOKEN is not configured";
    if (json) console.log(JSON.stringify({ skipped: true, action, reason }));
    else console.log(`ci cache ${action}: skipped (${reason})`);
    return 0;
  }
  const result = await syncSpecCacheRemote({ root, action, apiUrl, token, slug, repoKey, timeoutMs });
  if (json) {
    console.log(JSON.stringify(result));
  } else {
    const summary = action === "pull"
      ? `pulled ${result.pulled} pack(s) (${result.pulledBytes} B), landed ${result.landed}, seeded ${result.seeded} (${platformClass(process.versions.node.split(".")[0]!)})`
      : `harvested ${result.harvested}, pushed ${result.pushed} pack(s) (${result.pushedBytes} B), merged ${result.merged}`;
    console.log(`ci cache ${action}: ${summary}${result.trouble ? ` [warning: ${result.trouble}]` : ""}`);
  }
  return 0;
}

function proofShardWeight(spec: Spec, root: string, weights?: Readonly<Record<string, number>>): number {
  const configured = weights?.[spec.name] ?? weights?.[spec.file];
  if (configured !== undefined) return configured;
  const proofFile = spec.file.replace(/\.md$/, ".proof.dfy");
  const proofPath = path.join(root, proofFile);
  let proofLines = 0;
  try {
    if (fs.existsSync(proofPath)) proofLines = fs.readFileSync(proofPath, "utf8").split("\n").length;
  } catch { /* ignore */ }
  const hasRules = spec.rules.length > 0 || proofLines > 0;
  if (!hasRules) return 0;
  return Math.max(1, spec.rules.length * 3 + Math.ceil(proofLines / 20) + spec.imports.length);
}

export const assignProofShard = (specs: readonly Spec[], root: string, shard: number, shards: number, weights?: Readonly<Record<string, number>>) =>
  assignWeightedShard(specs, shard, shards, (spec) => proofShardWeight(spec, root, weights));

async function runCiPrecomputeProofs(root: string, args: string[], prepareProofReceipts: ProofPrepFn): Promise<number> {
  const { shard, shards, weights, listOnly, outParent, githubOutput } = parseShardCli(root, args);
  const specs = readSpecs(root);
  const assignment = assignProofShard(specs, root, shard, shards, weights);
  if (listOnly) return printShardListing(shard, shards, specs.length, assignment);
  fs.mkdirSync(outParent, { recursive: true });
  const { results, seedDirectory, partialDirectory } = await prepareProofReceipts(root, specs, assignment.modules, outParent);
  const transfer = seedDirectory ?? partialDirectory ?? fs.mkdtempSync(path.join(outParent, "proof-delta-"));
  if (githubOutput) fs.appendFileSync(githubOutput, `directory=${transfer}\n`);
  const failed = results.filter(({ ok }) => !ok);
  for (const row of failed) console.log(formatResult(row));
  const kind = seedDirectory ? "complete seed" : partialDirectory ? "partial seed" : "empty delta";
  console.log(`proof shard ${shard} of ${shards}: ${assignment.modules.length} specs, ${results.length} results, ${fs.readdirSync(transfer).length} ${kind} entries, ${failed.length} failed`);
  return failed.length ? 1 : 0;
}

function runCiTypecheckReceipt(root: string, args: string[]): number {
  const compilerArg = readFlag(args, "--compiler");
  const targetArg = args.find((arg, i) => !arg.startsWith("-") && args[i - 1] !== "--compiler");
  const dir = targetArg ? path.resolve(root, targetArg) : root;
  let compiler: "vibelang" | "tsc";
  if (compilerArg === "tsc" || compilerArg === "vibelang") {
    compiler = compilerArg;
  } else if (compilerArg === undefined) {
    compiler = loadConfig(dir).stages.types === "tsc" ? "tsc" : "vibelang";
  } else {
    throw new Error(`spec ci typecheck-receipt: expected --compiler vibelang|tsc (got ${compilerArg})`);
  }
  const wrote = writeTypecheckReceipt(dir, compiler);
  if (!wrote) {
    console.log(`ci typecheck-receipt: skipped (inputs not fingerprintable for ${dir})`);
  }
  return 0;
}

export async function runCiCommand(
  root: string,
  args: string[],
  prepareSimulationReceipts: SimulationPrepFn,
  prepareProofReceipts?: ProofPrepFn,
): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "precompute-simulations") {
    return runCiPrecomputeSimulations(root, rest, prepareSimulationReceipts);
  }
  if (sub === "precompute-proofs") {
    if (!prepareProofReceipts) throw new Error("precompute-proofs is not wired in this runner");
    return runCiPrecomputeProofs(root, rest, prepareProofReceipts);
  }
  if (sub === "cache") {
    return runCiCache(root, rest);
  }
  if (sub === "typecheck-receipt") {
    return runCiTypecheckReceipt(root, rest);
  }
  if (sub === "chromium") {
    const mode = rest[0] ?? "both";
    if (mode === "--prepare-shell") {
      if (!await prepareChromiumShell()) await installChromium("both", root);
      return 0;
    }
    if (mode !== "both" && mode !== "full" && mode !== "shell") {
      throw new Error(`spec ci chromium: expected both, full, shell, or --prepare-shell (got ${mode})`);
    }
    await installChromium(mode, root);
    return 0;
  }
  throw new Error("usage: spec ci <precompute-simulations|precompute-proofs|cache|typecheck-receipt|chromium> [options]");
}

function attachAndPropagateExit(exe: string, args: string[], cwd: string, label: string) {
  const child = startAttached(exe, args, cwd);
  child.once("error", (error) => {
    console.error(`${label} could not be started: ${error.message}`);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}

export function launchStudio(root: string, args: string[]) {
  const envPath = process.env.VIBESTACK_STUDIO_PATH;
  if (envPath) {
    const resolved = path.resolve(envPath);
    if (resolved.endsWith(".js") || resolved.endsWith(".mjs") || resolved.endsWith(".ts")) {
      attachAndPropagateExit(process.execPath, [resolved, ...args], root, "studio");
    } else {
      attachAndPropagateExit(resolved, args, root, "studio");
    }
    return;
  }

  const siblingServer = path.resolve(import.meta.dirname, "studio/dist/server.mjs");
  if (fs.existsSync(siblingServer)) {
    attachAndPropagateExit(process.execPath, [siblingServer, ...args], root, "studio");
    return;
  }

  const localBin = findBin("vibestack-studio", root);
  if (localBin) {
    attachAndPropagateExit(localBin, args, root, "studio");
    return;
  }

  const globalBin = onPath("vibestack-studio");
  if (globalBin) {
    attachAndPropagateExit(globalBin, args, root, "studio");
    return;
  }

  runOwnRelease("vibestack-studio", root, args, "studio");
}

export function launchCreate(root: string, args: string[]) {
  const siblingDist = path.resolve(import.meta.dirname, "../../create-vibestack/dist/cli.js");
  const siblingSrc = path.resolve(import.meta.dirname, "../../create-vibestack/src/cli.ts");
  if (fs.existsSync(siblingDist)) {
    attachAndPropagateExit(process.execPath, [siblingDist, ...args], root, "create-vibestack");
    return;
  }
  if (fs.existsSync(siblingSrc)) {
    attachAndPropagateExit(process.execPath, [siblingSrc, ...args], root, "create-vibestack");
    return;
  }

  const localBin = findBin("create-vibestack", root);
  if (localBin) {
    attachAndPropagateExit(localBin, args, root, "create-vibestack");
    return;
  }

  const globalBin = onPath("create-vibestack");
  if (globalBin) {
    attachAndPropagateExit(globalBin, args, root, "create-vibestack");
    return;
  }

  runOwnRelease("create-vibestack", root, args, "create-vibestack");
}

/**
 * Runs `pkg` from the tarball of the release this Vibestack came from: a release's tarballs never change, where pnpm
 * and npx keep whatever they first downloaded from the moving `latest` URL.
 */
function runOwnRelease(pkg: Exclude<ReleasePackage, "vibestack">, root: string, args: string[], label: string) {
  const tarball = versionedReleaseTarballUrl(pkg, resolvePackageAssets().version);
  if (onPath("pnpm")) attachAndPropagateExit("pnpm", ["dlx", `--package=${tarball}`, pkg, ...args], root, label);
  else attachAndPropagateExit("npx", ["--yes", `--package=${tarball}`, pkg, ...args], root, label);
}
