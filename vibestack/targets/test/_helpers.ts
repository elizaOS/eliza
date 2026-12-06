import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as quintCli from "@informalsystems/quint/dist/src/cliCommands.js";
import * as quintReporting from "@informalsystems/quint/dist/src/cliReporting.js";
import type { Memory } from "../../cache.ts";
import type { ResolvedOwnerConfig, TargetLang, TestsStageMode, TypesStageMode } from "../../config.ts";
import { generate, type Model } from "../../gen.ts";
import { emitPythonOwner } from "../../gen/python.ts";
import { emitRustOwner } from "../../gen/rust.ts";
import { parseIrJson } from "../../gen/types.ts";
import { readSpecs, type Spec } from "../../parse.ts";

export function fixtureCitation(spec: string, heading: string): string {
  return `${spec}, ${JSON.stringify(heading)}`;
}

export function writeTestFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, "utf8");
  }
}

export function createTempTracker() {
  const dirs: string[] = [];
  return {
    makeTempDir(prefix: string): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    cleanup(): void {
      while (dirs.length > 0) {
        fs.rmSync(dirs.pop()!, { recursive: true, force: true });
      }
    },
  };
}

export function makeTestMemory(root: string): Memory {
  return { root, fresh: false, used: new Set<string>() };
}

export function makeTestOwnerConfig(
  lang: TargetLang,
  types: Exclude<TypesStageMode, "auto">,
  tests: Exclude<TestsStageMode, "auto">,
  overrides: Partial<ResolvedOwnerConfig> = {},
): ResolvedOwnerConfig {
  return {
    area: "",
    dir: "",
    lang,
    targets: [lang],
    runtime: "plain",
    faces: { effect: false, store: false, react: false, uniffi: false, hypothesis: false },
    stages: { types, tests, explore: "skip", verify: "none" },
    drivers: {},
    ...overrides,
  };
}

export function canonicalWireJson(value: unknown): string {
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (value === null || typeof value !== "object") {
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) return `[${value.map((x) => canonicalWireJson(x)).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalWireJson(rec[k])}`).join(",")}}`;
}

export async function typecheckSpecsWithQuint(
  specs: Spec[],
  dir: string,
  options?: { mainModule?: string; passMain?: boolean },
): Promise<{ irs: Map<string, any>; mainTyped: any }> {
  for (const s of specs) fs.writeFileSync(path.join(dir, `${s.name}.qnt`), s.qnt, "utf8");
  const irs = new Map<string, any>();
  let mainTyped: any;
  for (const s of specs) {
    const input = path.join(dir, `${s.name}.qnt`);
    const out = path.join(dir, `${s.name}.ir.json`);
    const loaded = await quintCli.load(options?.passMain ? { input, out, main: s.name } : { input, out });
    const parsed = await loaded.asyncChain(quintCli.parse);
    const typed = await parsed.asyncChain(quintCli.typecheck);
    quintReporting.writeOutputToJson(out, typed.isRight() ? typed.value : typed.value.stage);
    if (!typed.isRight()) {
      throw new Error(`Quint typecheck failed for ${s.name}: ${fs.readFileSync(out, "utf8")}`);
    }
    if (options?.mainModule && s.name === options.mainModule) mainTyped = typed.value;
    irs.set(s.name, parseIrJson(fs.readFileSync(out, "utf8")));
  }
  return { irs, mainTyped };
}

export async function compileSpecsWithQuint(
  specs: Spec[],
  dir: string,
  options?: { mainModule?: string; passMain?: boolean },
): Promise<{ models: Map<string, Model>; mainTyped: any }> {
  const { irs, mainTyped } = await typecheckSpecsWithQuint(specs, dir, options);
  const models = new Map<string, Model>();
  for (const s of specs) {
    const origins = new Map<string, { rule: string; line: number }>();
    for (const r of s.rules) for (const d of r.defs) origins.set(d, { rule: r.key, line: r.line });
    models.set(s.name, generate(irs.get(s.name), s.name, s.file, (d) => origins.get(d), models));
  }
  return { models, mainTyped };
}

export async function compileSpecMarkdown(
  makeTempDir: (prefix: string) => string,
  specName: string,
  specMd: string,
  prefix: string,
  relFile = `spec/${specName}.md`,
): Promise<{ specs: Spec[]; models: Map<string, Model>; model: Model }> {
  const root = makeTempDir(`${prefix}-root-`);
  const specs = readSpecs(root, { [relFile]: specMd });
  const qntDir = makeTempDir(`${prefix}-qnt-`);
  const { models } = await compileSpecsWithQuint(specs, qntDir);
  const target = specs.find((s) => s.file === relFile);
  const model = target ? models.get(target.name) : models.get(specName);
  if (!model) throw new Error(`missing compiled model ${specName}`);
  return { specs, models, model };
}

export function writeEmittedFiles(genDir: string, files: readonly { path: string; content: string }[]): void {
  for (const f of files) {
    const target = path.join(genDir, f.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.content, "utf8");
  }
}

export async function loadGeneratedTsModule(
  dir: string,
  models: Map<string, Model>,
  mainModule: string,
): Promise<Record<string, unknown>> {
  fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ type: "module" })}\n`, "utf8");
  fs.writeFileSync(
    path.join(dir, "_machine.ts"),
    fs.readFileSync(path.join(import.meta.dirname, "../../machine.ts"), "utf8"),
    "utf8",
  );
  for (const [name, model] of models) {
    fs.writeFileSync(path.join(dir, `${name}.ts`), model.ts, "utf8");
  }
  return await import(`${pathToFileURL(path.join(dir, `${mainModule}.ts`)).href}?t=${Date.now()}`) as Record<string, unknown>;
}

export function runCargoTestWithFallback(
  root: string,
  manifest: string,
  testName: string,
  targetDir: string,
  errorLabel: string,
): void {
  const env = { ...process.env, CARGO_TARGET_DIR: targetDir };
  const args = ["test", "--manifest-path", manifest, "--test", testName, "--quiet"];
  try {
    execFileSync("cargo", args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err: any) {
    const output = `${err?.stdout ?? ""}\n${err?.stderr ?? ""}`;
    if (/download|network|connect|query/i.test(output)) {
      execFileSync("cargo", [args[0], "--offline", ...args.slice(1)], { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } else {
      throw new Error(`${errorLabel}:\n${output}`, { cause: err });
    }
  }
}

export function emitAndPrepareRustRoot(
  root: string,
  specs: Spec[],
  models: Map<string, Model>,
  needed: readonly string[],
  namespace: string,
): string {
  const emitted = emitRustOwner({
    root,
    ownerDir: root,
    namespace,
    owner: makeTestOwnerConfig("rust", "cargo", "cargo"),
    specs,
    models,
    needed,
  });
  const genDir = path.join(root, "gen");
  writeEmittedFiles(genDir, emitted.files);
  return genDir;
}

export function emitAndRunPythonScript(
  root: string,
  specs: Spec[],
  models: Map<string, Model>,
  needed: readonly string[],
  namespace: string,
  script: string,
  extraArgs: string[],
  errorLabel: string,
): string {
  const emitted = emitPythonOwner({
    root,
    ownerDir: root,
    namespace,
    owner: makeTestOwnerConfig("python", "pyright", "pytest"),
    specs,
    models,
    needed,
  });
  writeEmittedFiles(path.join(root, "gen"), emitted.files);
  const r = spawnSync("python3", ["-c", script, ...extraArgs], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PYTHONPATH: root, PYTHONDONTWRITEBYTECODE: "1" },
  });
  if (r.status !== 0) {
    throw new Error(`${errorLabel} (exit ${r.status}):\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
  }
  return r.stdout;
}

export const HAS_FORGE = spawnSync("forge", ["--version"], { stdio: "ignore" }).status === 0;
