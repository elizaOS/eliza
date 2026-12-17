import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type * as TS from "typescript";
import { memoryDir, memoryLimited, withPreload } from "./memory.ts";
import { activePeerCount, bin, exec, startAttached, writeWhole } from "./run.ts";

type GenerationLayout = { kind: "ordinary" | "proof-directory"; owners: [string, string | null][]; dirs: string[]; configuration: string } | { kind: "invalid" };
const inProofDirectory = (file: string) => file.includes(".proof.dfy/");
const ledgerInput = /^!(?:[A-Za-z0-9][A-Za-z0-9._-]*\/\*\/)?spec\/lock\.json$/;

const VALUE_FLAGS = new Set([
  "--api", "--cache", "--cache-dir", "--concurrency", "--cpuprofile", "--cwd",
  "--env-mode", "--experimental-space-id", "--filter", "-F", "--framework-inference",
  "--heap", "--log-order", "--log-prefix", "--output-logs", "--profile",
  "--remote-cache-timeout", "--remote-cache-upload-timeout", "--root-turbo-json",
  "--team", "--token", "--ui", "--verbosity",
]);
const OPTIONAL_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  "--dry": new Set(["json", "text"]),
  "--dry-run": new Set(["json", "text"]),
  "--summarize": new Set(["true", "false"]),
};

// eslint-disable-next-line no-control-regex
export function taskSpecText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function taskSpecSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const taskSpecValueIdFields = new Set(["name", "kind", "type", "task"])
const taskSpecValueSourceFields = new Set([])
export function taskSpecValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (taskSpecValueIdFields.has(field)) return taskSpecText(value)
    if (taskSpecValueSourceFields.has(field)) return taskSpecSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(taskSpecValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = taskSpecText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (taskSpecValueIdFields.has(field) || taskSpecValueSourceFields.has(field)) ? field : clean
      const cleaned = taskSpecValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function taskSpecName(value: unknown): string {
  return typeof value === "string" ? taskSpecText(value) : ""
}

export function invokedTasks(args: readonly string[]): string[] {
  const tasks: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = taskSpecText(args[i]);
    if (arg === "--") break;
    if (arg.startsWith("-")) {
      if (!arg.includes("=")) {
        if (VALUE_FLAGS.has(arg)) { i++; continue; }
        const allowed = OPTIONAL_VALUE_FLAGS[arg];
        if (allowed && args[i + 1] !== undefined && allowed.has(taskSpecText(args[i + 1]))) i++;
      }
      continue;
    }
    tasks.push(arg);
  }
  return tasks;
}

export function bareTask(spec: string): string {
  const plain = taskSpecText(spec);
  const hash = plain.indexOf("#");
  return hash >= 0 ? plain.slice(hash + 1) : plain;
}

function isFormalTask(spec: string): boolean {
  const name = bareTask(spec);
  return name === "check" || name === "verify" || name === "test:models"
    || (name.startsWith("selftest") && name !== "selftest:docs" && name !== "selftest:diff-fuzz" && !name.startsWith("selftest:targets:"));
}

function isRuntimeToolchainTask(spec: string): boolean {
  const name = bareTask(spec);
  return name === "gen" || name === "test" || name === "test:browser";
}

function isFormalToolchainRef(value: string): boolean {
  return value.includes("toolchain.json") && !value.includes("toolchain-runtime.json");
}

function isRuntimeToolchainRef(value: string): boolean {
  return value.includes("toolchain-runtime.json");
}

function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function readJsonObject(file: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(file)) return undefined;
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch { return undefined; }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    if (!file.endsWith(".jsonc")) return undefined;
    try {
      const parsed: unknown = JSON.parse(stripJsonc(text));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
    } catch {
      return undefined;
    }
  }
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const nativeKeys = { python: "VIBESTACK_PYTHON_TOOLCHAIN", rust: "VIBESTACK_RUST_TOOLCHAIN" } as const;
type NativeTarget = keyof typeof nativeKeys;

interface TaskNeeds {
  readonly native?: ReadonlySet<NativeTarget>;
  readonly toolchainFormal: boolean;
  readonly toolchainRuntime: boolean;
  readonly evaluator: boolean;
  readonly reachesGen: boolean;
}

export function matchingTaskKeys(taskMap: Record<string, unknown>, spec: string, contextPkg?: string): string[] {
  spec = taskSpecText(spec);
  if (contextPkg !== undefined) contextPkg = taskSpecText(contextPkg);
  taskMap = Object.fromEntries(Object.entries(taskMap).map(([key, value]) => [taskSpecText(key), value]));
  if (spec.startsWith("^")) {
    const name = spec.slice(1);
    return Object.keys(taskMap).filter((key) => key === name || (!key.startsWith("//#") && key.endsWith(`#${name}`)));
  }
  if (spec.includes("#")) {
    if (Object.hasOwn(taskMap, spec)) return [spec];
    const name = bareTask(spec);
    return Object.hasOwn(taskMap, name) ? [name] : [];
  }
  if (contextPkg !== undefined) {
    const scoped = `${contextPkg}#${spec}`;
    if (Object.hasOwn(taskMap, scoped)) return [scoped];
    return Object.hasOwn(taskMap, spec) ? [spec] : [];
  }
  return Object.keys(taskMap).filter((key) => key === spec || key.endsWith(`#${spec}`));
}

function resolveTaskNeeds(root: string, args: readonly string[], tasks: readonly string[], env: NodeJS.ProcessEnv, readJson = readJsonObject): TaskNeeds {
  const conservative: TaskNeeds = { toolchainFormal: true, toolchainRuntime: true, evaluator: true, reachesGen: true };
  const boundary = args.indexOf("--");
  const options = boundary < 0 ? args : args.slice(0, boundary);
  const cwd = turboOption(options, "--cwd");
  if (cwd && (!cwd.value || path.resolve(root, cwd.value) !== path.resolve(root))) return conservative;
  const explicit = turboOption(options, "--root-turbo-json");
  const selected = explicit?.value ?? env.TURBO_ROOT_TURBO_JSON;
  if ((explicit && !explicit.value) || selected === "") return conservative;
  const files = selected === undefined
    ? ["turbo.json", "turbo.jsonc"].map((name) => path.join(root, name)).filter((file) => fs.existsSync(file))
    : [path.resolve(root, selected)];
  if (files.length !== 1) return conservative;
  const config = readJson(files[0]);
  if (!config || !isRecordObject(config.tasks)) return conservative;
  const taskMap = config.tasks;
  const globalFormalToolchain = Array.isArray(config.globalDependencies)
    && config.globalDependencies.some((dep) => typeof dep === "string" && isFormalToolchainRef(dep));
  const globalRuntimeToolchain = Array.isArray(config.globalDependencies)
    && config.globalDependencies.some((dep) => typeof dep === "string" && isRuntimeToolchainRef(dep));
  const globalEvaluator = Array.isArray(config.globalEnv)
    && config.globalEnv.includes("VIBESTACK_QUINT_EVALUATOR");
  let toolchainFormal = globalFormalToolchain;
  let toolchainRuntime = globalRuntimeToolchain;
  let evaluator = globalEvaluator;
  const native = new Set<NativeTarget>();
  const readNativeKeys = (keys: unknown) => {
    if (!Array.isArray(keys)) return;
    for (const lang of Object.keys(nativeKeys) as NativeTarget[]) {
      const key = nativeKeys[lang];
      if (keys.includes(key) && !env[key]) native.add(lang);
    }
  };
  readNativeKeys(config.globalEnv);
  let reachesGen = false;
  const only = options.includes("--only");
  const visited = new Set<string>();
  const queue: string[] = [];
  const enqueue = (key: string) => {
    if (visited.has(key)) return;
    visited.add(key);
    queue.push(key);
  };
  for (const spec of tasks) {
    if (isFormalTask(spec)) { toolchainFormal = true; evaluator = true; }
    if (isRuntimeToolchainTask(spec)) toolchainRuntime = true;
    if (spec === "//#gen" || spec === "gen") reachesGen = true;
    for (const key of matchingTaskKeys(taskMap, spec)) enqueue(key);
  }
  while (queue.length > 0) {
    const key = queue.pop()!;
    if (key === "//#gen") reachesGen = true;
    if (isFormalTask(key)) { toolchainFormal = true; evaluator = true; }
    if (isRuntimeToolchainTask(key)) toolchainRuntime = true;
    const def = taskMap[key];
    if (!isRecordObject(def)) continue;
    if (Array.isArray(def.inputs)) {
      if (!toolchainFormal && def.inputs.some((input) => typeof input === "string" && isFormalToolchainRef(input))) {
        toolchainFormal = true;
      }
      if (!toolchainRuntime && def.inputs.some((input) => typeof input === "string" && isRuntimeToolchainRef(input))) {
        toolchainRuntime = true;
      }
    }
    readNativeKeys(def.env);
    if (!evaluator && Array.isArray(def.env) && def.env.includes("VIBESTACK_QUINT_EVALUATOR")) {
      evaluator = true;
    }
    if (only || !Array.isArray(def.dependsOn)) continue;
    const hash = key.indexOf("#");
    const contextPkg = hash >= 0 ? key.slice(0, hash) : undefined;
    for (const dep of def.dependsOn) {
      if (typeof dep !== "string") continue;
      if (dep === "//#gen") reachesGen = true;
      const target = dep.startsWith("^") ? dep.slice(1) : dep;
      if (isFormalTask(target)) { toolchainFormal = true; evaluator = true; }
      if (isRuntimeToolchainTask(target)) toolchainRuntime = true;
      for (const nextKey of matchingTaskKeys(taskMap, dep, contextPkg)) enqueue(nextKey);
    }
  }
  return { toolchainFormal, toolchainRuntime, evaluator, reachesGen, native };
}

async function generationLayout(root: string): Promise<GenerationLayout> {
  try {
    const [{ cargoWorkspaceMemberDirs, loadConfig, OWNER_MANIFEST_FILES }, { specFiles }, { codeDirs, digest, owner }] = await Promise.all([
      import("./config.ts"),
      import("./parse.ts"),
      import("./util.ts"),
    ]);
    const specDir = loadConfig(root).spec.dir;
    const files = specFiles(root);
    const areas = [...new Set(files.map((file) => file.slice(specDir.length + 1).split("/")).filter((parts) => parts.length > 1).map((parts) => parts[0]))].sort();
    const dirs = codeDirs(root);
    const inputs = [
      "vibestack.json",
      ...dirs.flatMap((dir) => [
        ...OWNER_MANIFEST_FILES.map((file) => dir + file),
        ...[...cargoWorkspaceMemberDirs(path.join(root, dir))].sort().map((member) => `${dir}${member}/Cargo.toml`),
      ]),
      ...(specDir === "spec" ? [] : files),
    ];
    const configuration = digest(JSON.stringify(inputs.flatMap((file) => {
      const absolute = path.join(root, file);
      return fs.statSync(absolute, { throwIfNoEntry: false })?.isFile() ? [[file, digest(fs.readFileSync(absolute, "utf8"))]] : [];
    })));
    return {
      kind: files.some(inProofDirectory) ? "proof-directory" : "ordinary",
      owners: areas.map((area) => [area, owner(root, `${specDir}/${area}/`) ?? null]),
      dirs,
      configuration,
    };
  } catch {
    return { kind: "invalid" };
  }
}

function readGenerationConfig(file: string) {
  const config: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!config || typeof config !== "object" || !("tasks" in config)) return;
  const { tasks } = config;
  if (!tasks || typeof tasks !== "object" || !("//#gen" in tasks)) return;
  const gen = tasks["//#gen"];
  if (!gen || typeof gen !== "object" || !("inputs" in gen)) return;
  return { config, tasks, gen };
}

function isWorkspacePipeline(root: string): boolean {
  return [
    path.join(root, "vibestack", "tasks.ts"),
    path.join(root, "packages", "vibestack", "src", "tasks.ts"),
    path.join(root, "packages", "vibestack", "dist", "tasks.js"),
    path.join(root, "node_modules", "vibestack", "dist", "tasks.js"),
  ].includes(import.meta.filename);
}

async function generationConfig(root: string, args: string[], env: NodeJS.ProcessEnv) {
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_JOB !== "verify" || env.GITHUB_WORKSPACE !== root ||
      !env.GITHUB_REPOSITORY || !env.GITHUB_WORKFLOW_REF?.startsWith(`${env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`) ||
      !isWorkspacePipeline(root) || args.includes("--") || env.TURBO_ROOT_TURBO_JSON !== undefined ||
      args.some((arg) => /^--cwd(?:=|$)/.test(arg))) return;
  const options = args.flatMap((arg, index) => /^--root-turbo-json(?:=|$)/.test(arg) ? [index] : []);
  if (options.length > 1 || (args.includes("--only") && (options.length || !args.includes("//#gen")))) return;
  const index = options[0] ?? args.length;
  const option = args[index];
  const separate = option === "--root-turbo-json";
  const file = separate ? args[index + 1] : option?.slice("--root-turbo-json=".length);
  if (option && (!file || (separate && file.startsWith("-")))) return;
  const { digest, packageScripts } = await import("./util.ts");
  let selected: ReturnType<typeof readGenerationConfig>;
  try {
    const scripts = packageScripts(root);
    const validGenScripts = new Set(["node vibestack/spec.ts gen", "node packages/vibestack/src/spec.ts gen", "spec gen", "vibestack gen"]);
    if (!validGenScripts.has(scripts.gen) || scripts.pregen || scripts.postgen ||
        fs.lstatSync(path.join(root, "turbo.jsonc"), { throwIfNoEntry: false })) return;
    const stock = readGenerationConfig(path.join(root, "turbo.json"));
    if (!stock) return;
    selected = stock;
    if (file) {
      const resolved = path.resolve(root, file);
      if (!fs.statSync(resolved).isFile()) return;
      selected = readGenerationConfig(resolved);
      if (!selected || !isDeepStrictEqual(stock.gen, selected.gen)) return;
    }
  } catch {
    return;
  }
  const { config, tasks, gen } = selected;
  const inputs: unknown = gen.inputs;
  if (!Array.isArray(inputs) || !inputs.includes("spec/**") || inputs.some((input) => typeof input !== "string" || (input.startsWith("!") && !ledgerInput.test(input)) || input.includes(".cache"))) return;
  const layout = await generationLayout(root);
  const shape = JSON.stringify({ version: 1, layout });
  const layoutInput = ".cache/gen-layout-" + digest(shape) + ".json";
  const projected = JSON.stringify({
    ...config,
    tasks: { ...tasks, "//#gen": { ...gen, inputs: [...inputs, layoutInput, ...(layout.kind === "ordinary" ? ["!spec/**/*.proof.dfy"] : [])] } },
  });
  const projectedPath = path.join(root, ".cache", "gen-turbo-" + digest(projected) + ".json");
  for (const [file, text] of [[path.join(root, layoutInput), shape], [projectedPath, projected]]) {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() || fs.readFileSync(file, "utf8") !== text) writeWhole(file, text);
  }
  return { path: projectedPath, index, count: separate ? 2 : option ? 1 : 0 };
}

const legacyProofInput = /^!(spec|[A-Za-z0-9][A-Za-z0-9._-]*\/\*\/spec)\/\*\*\/\*\.proof\.dfy$/;

function turboOption(args: readonly string[], name: string): { index: number; count: number; value?: string } | undefined {
  const index = args.findLastIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  if (index < 0) return;
  const separate = args[index] === name;
  const value = separate ? args[index + 1] : args[index].slice(name.length + 1);
  return { index, count: separate ? 2 : 1, value: value && (!separate || !value.startsWith("-")) ? value : undefined };
}

async function sameTurboWorkspace(root: string, args: readonly string[]): Promise<boolean> {
  const cwd = turboOption(args, "--cwd");
  if (!cwd) return true;
  if (!cwd.value) return false;
  try {
    const { projectRoot } = await import("./util.ts");
    const workspace = fs.realpathSync(root);
    const directory = projectRoot(cwd.value, root);
    const relative = path.relative(workspace, directory);
    if (!relative) return true;
    if (path.isAbsolute(relative) || relative.split(path.sep)[0] === ".." || args.includes("--skip-infer")) return false;
    let member: string | undefined;
    for (let at = directory; path.relative(workspace, at); at = path.dirname(at)) {
      if ([".git", "pnpm-workspace.yaml"].some((file) => fs.existsSync(path.join(at, file)))) return false;
      if (!member && fs.existsSync(path.join(at, "package.json"))) member = at;
    }
    if (!member) return true;
    const listed = await exec("pnpm", ["list", "--recursive", "--depth", "-1", "--json"], root);
    const projects: unknown = listed.status === 0 ? JSON.parse(listed.stdout) : undefined;
    return Array.isArray(projects) && projects.some((project: unknown) =>
      typeof project === "object" && project !== null && "path" in project && project.path === member);
  } catch {
    return false;
  }
}

type LegacySpecInput = { directory: string; kind: "invalid" } | { directory: string; kind: "hidden"; models: [string, string][] };

async function legacySpecInputs(root: string, scopes: readonly string[]): Promise<LegacySpecInput[]> {
  const [{ specFiles }, { digest }] = await Promise.all([import("./parse.ts"), import("./util.ts")]);
  const signature: LegacySpecInput[] = [];
  for (const scope of new Set(scopes)) {
    const [container] = scope.split("/");
    const directory = path.join(root, container);
    const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!entry) continue;
    const projects = scope === "spec" ? [root] : entry.isDirectory()
      ? fs.readdirSync(directory, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => path.join(directory, item.name))
      : [];
    for (const project of projects.sort()) {
      const name = path.relative(root, path.join(project, "spec"));
      const spec = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
      if (!spec) continue;
      if (!spec.isDirectory()) {
        signature.push({ directory: name, kind: "invalid" });
        continue;
      }
      try {
        const hidden = specFiles(project).filter(inProofDirectory);
        if (hidden.length) signature.push({ directory: name, kind: "hidden", models: hidden.map((file) => [file, digest(fs.readFileSync(path.join(project, file), "utf8"))]) });
      } catch {
        signature.push({ directory: name, kind: "invalid" });
      }
    }
  }
  return signature;
}

function configProperty(ts: typeof TS, node: TS.Expression | undefined, name: string): TS.Expression | undefined {
  if (!node || !ts.isObjectLiteralExpression(node)) return;
  const matches = node.properties.filter((property): property is TS.PropertyAssignment =>
    ts.isPropertyAssignment(property) && ts.isStringLiteral(property.name) && property.name.text === name);
  if (matches.length === 1) return matches[0].initializer;
}

async function declaredRemoteApiUrl(root: string, readJson = readJsonObject): Promise<string | undefined> {
  for (const name of ["turbo.json", "turbo.jsonc"]) {
    const file = path.join(root, name);
    const parsed = readJson(file);
    if (parsed) {
      const remoteCache = parsed.remoteCache;
      if (remoteCache && typeof remoteCache === "object" && "apiUrl" in remoteCache && typeof remoteCache.apiUrl === "string") {
        return remoteCache.apiUrl;
      }
      return undefined;
    }
  }
  const jsoncFile = path.join(root, "turbo.jsonc");
  if (!fs.existsSync(jsoncFile)) return undefined;
  try {
    const ts = (await import("./util.ts")).tsApi();
    const source = ts.parseJsonText(jsoncFile, fs.readFileSync(jsoncFile, "utf8"));
    const remoteCache = configProperty(ts, source.statements[0]?.expression, "remoteCache");
    const apiUrl = configProperty(ts, remoteCache, "apiUrl");
    return apiUrl && ts.isStringLiteral(apiUrl) ? apiUrl.text : undefined;
  } catch {
    return undefined;
  }
}

async function legacyGenerationConfig(root: string, args: string[], env: NodeJS.ProcessEnv, reachesGen: boolean) {
  if (!reachesGen) return;
  const boundary = args.indexOf("--");
  const options = boundary < 0 ? args : args.slice(0, boundary);
  const explicit = turboOption(options, "--root-turbo-json");
  const selected = explicit?.value ?? env.TURBO_ROOT_TURBO_JSON;
  if ((explicit && !explicit.value) || selected === "") return;
  const files = selected === undefined ? ["turbo.json", "turbo.jsonc"].map((name) => path.join(root, name)).filter((file) => fs.existsSync(file)) : [path.resolve(root, selected)];
  if (files.length !== 1) return;
  const [file] = files;
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch { return; }
  if (!text.includes(".proof.dfy")) return;
  let scopes: string[];
  let buildOverlay: (input: string) => string;
  let parsedJson: unknown;
  let jsonOk = false;
  try {
    parsedJson = JSON.parse(text);
    jsonOk = true;
  } catch { /* fall back to tsApi for JSONC */ }
  if (jsonOk) {
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson) || !("tasks" in parsedJson)) return;
    const configObj = parsedJson as Record<string, unknown>;
    const taskMap = configObj.tasks;
    if (!taskMap || typeof taskMap !== "object" || Array.isArray(taskMap) || !("//#gen" in taskMap)) return;
    const gen = (taskMap as Record<string, unknown>)["//#gen"];
    if (!gen || typeof gen !== "object" || Array.isArray(gen) || !("inputs" in gen)) return;
    const inputs = (gen as { inputs?: unknown }).inputs;
    if (!Array.isArray(inputs)) return;
    scopes = inputs.flatMap((element) => typeof element === "string" ? legacyProofInput.exec(element)?.slice(1) ?? [] : []);
    if (!scopes.length) return;
    buildOverlay = (input: string) => JSON.stringify({
      ...configObj,
      tasks: { ...(taskMap as Record<string, unknown>), "//#gen": { ...(gen as Record<string, unknown>), inputs: [input, ...inputs] } },
    });
  } else {
    const ts = (await import("./util.ts")).tsApi();
    const source = ts.parseJsonText(file, text);
    const taskMap = configProperty(ts, source.statements[0]?.expression, "tasks");
    const gen = configProperty(ts, taskMap, "//#gen");
    const inputs = configProperty(ts, gen, "inputs");
    if (!inputs || !ts.isArrayLiteralExpression(inputs)) return;
    scopes = inputs.elements.flatMap((element) => ts.isStringLiteral(element) ? legacyProofInput.exec(element.text)?.slice(1) ?? [] : []);
    if (!scopes.length) return;
    const position = inputs.getStart(source) + 1;
    buildOverlay = (input: string) => text.slice(0, position) + `${JSON.stringify(input)},` + text.slice(position);
  }
  if (!await sameTurboWorkspace(root, options)) return;
  const [{ digest }, hidden, genLayout] = await Promise.all([
    import("./util.ts"),
    legacySpecInputs(root, scopes),
    generationLayout(root),
  ]);
  const layout = JSON.stringify({ version: 1, hidden, layout: genLayout });
  const input = `.cache/gen-legacy-${digest(layout)}.json`;
  const overlay = buildOverlay(input);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-turbo-"));
  const config = path.join(directory, path.basename(file));
  try {
    const marker = path.join(root, input);
    if (!fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile() || fs.readFileSync(marker, "utf8") !== layout) writeWhole(marker, layout);
    fs.writeFileSync(config, overlay, { mode: 0o600 });
    return { args: args.toSpliced(explicit?.index ?? 0, explicit?.count ?? 0, `--root-turbo-json=${config}`), directory };
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function withDynamicConcurrency(options: string[], env: NodeJS.ProcessEnv): string[] {
  const boundary = options.indexOf("--");
  const head = boundary < 0 ? options : options.slice(0, boundary);
  if (env.TURBO_CONCURRENCY !== undefined || turboOption(head, "--concurrency")
      || head.some((arg) => arg === "--dry" || arg.startsWith("--dry=") || arg === "--dry-run" || arg.startsWith("--dry-run="))) {
    return options;
  }
  const peers = activePeerCount();
  if (peers <= 1) return options;
  const cap = Math.max(1, Math.floor(os.availableParallelism() / peers));
  const flag = `--concurrency=${cap}`;
  return boundary < 0 ? [...options, flag] : options.toSpliced(boundary, 0, flag);
}

function resolveTurboBinary(turboPackage: string): { exe: string; prefixArgs: string[] } {
  const pkgDir = path.dirname(turboPackage);
  const turboEntry = path.resolve(pkgDir, JSON.parse(fs.readFileSync(turboPackage, "utf8")).bin.turbo);
  if (process.platform !== "win32") {
    const explicit = process.env.TURBO_BINARY_PATH;
    if (explicit && fs.existsSync(explicit)) return { exe: explicit, prefixArgs: [] };
    const platform = process.platform === "android" ? "linux" : process.platform;
    const arch = process.arch === "x64" ? "64" : process.arch;
    const req = createRequire(turboPackage);
    for (const candidate of [`@turbo/${platform}-${arch}/bin/turbo`, `turbo-${platform}-${arch}/bin/turbo`]) {
      try {
        const resolved = req.resolve(candidate);
        if (fs.existsSync(resolved)) return { exe: resolved, prefixArgs: [] };
      } catch { /* try next candidate */ }
    }
  }
  return { exe: process.execPath, prefixArgs: [turboEntry] };
}

export async function runTasks(root: string, args: string[]): Promise<number | null> {
  const tasks = invokedTasks(args);
  let env: NodeJS.ProcessEnv = { ...process.env, TURBO_TELEMETRY_DISABLED: "1" };
  const turboJsonCache = new Map<string, Record<string, unknown> | undefined>();
  const cachedJson = (file: string) => {
    if (!turboJsonCache.has(file)) turboJsonCache.set(file, readJsonObject(file));
    return turboJsonCache.get(file);
  };
  const needs = resolveTaskNeeds(root, args, tasks, env, cachedJson);
  if (!needs.native) for (const key of Object.values(nativeKeys)) env[key] ||= randomUUID();
  const native = [...(needs.native ?? [])];
  if (needs.toolchainFormal || needs.toolchainRuntime || needs.evaluator || native.length) {
    const [toolchainMod, installedMod] = await Promise.all([
      needs.toolchainFormal || needs.toolchainRuntime || native.length ? import("./toolchain.ts") : Promise.resolve(undefined),
      needs.evaluator ? import("./installed.ts") : Promise.resolve(undefined),
    ]);
    const toolchainPromise = toolchainMod && (needs.toolchainFormal || needs.toolchainRuntime)
      ? toolchainMod.toolchainFingerprint({
          root,
          formal: needs.toolchainFormal,
          resolveTarget: async (lang) => (await import("./targets/index.ts")).loadTarget(lang),
        })
      : undefined;
    const nativePromise = native.length && toolchainMod ? (async () => {
      const { loadTarget } = await import("./targets/index.ts");
      const fingerprint = await toolchainMod.toolchainFingerprint({ root, formal: false, targets: native, resolveTarget: loadTarget });
      for (const lang of native) {
        const entries = Object.entries(fingerprint.targetToolchains ?? {}).filter(([key]) => key === lang || key.startsWith(`${lang}:`));
        env[nativeKeys[lang]] = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
      }
    })() : undefined;
    if (installedMod) {
      env.VIBESTACK_QUINT_EVALUATOR = installedMod.evaluatorIdentity(root) ?? randomUUID();
    }
    const [computed] = await Promise.all([toolchainPromise, nativePromise]);
    if (computed && toolchainMod) {
      const writeIfChanged = (file: string, value: unknown) => {
        const text = JSON.stringify(value) + "\n";
        if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) writeWhole(file, text);
      };
      if (needs.toolchainFormal) {
        writeIfChanged(path.join(root, ".cache", "toolchain.json"), computed);
      }
      if (needs.toolchainRuntime || needs.toolchainFormal) {
        writeIfChanged(path.join(root, ".cache", "toolchain-runtime.json"), toolchainMod.runtimeToolchainFrom(computed));
      }
    }
  }
  const credentials = path.join(os.homedir(), ".config", "vibestack", "turbo-cache.json");
  if (env.TURBO_TOKEN === undefined && fs.existsSync(credentials)) {
    const [{ cacheCredentials }, declared] = await Promise.all([
      import("./toolchain.ts"),
      declaredRemoteApiUrl(root, cachedJson),
    ]);
    try {
      const cache = JSON.parse(fs.readFileSync(credentials, "utf8"));
      if (cache && typeof cache === "object") env = cacheCredentials(env, args, declared, cache);
    } catch (error) {
      console.error(`warning: ignoring malformed ${credentials}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const turboPackage = createRequire(bin("turbo", root)).resolve("turbo/package.json");
  const turboBin = resolveTurboBinary(turboPackage);
  const legacy = await legacyGenerationConfig(root, args, env, needs.reachesGen);
  try {
    const config = legacy ? undefined : await generationConfig(root, args, env);
    const baseOptions = legacy?.args ?? (config ? args.toSpliced(config.index, config.count, "--root-turbo-json", config.path) : args);
    const options = withDynamicConcurrency(baseOptions, env);
    // Turbo drops variables it is not told to pass, XDG_CACHE_HOME among them, so the preload's address says where memory is kept.
    const preload = pathToFileURL(path.join(import.meta.dirname, `memory-preload${path.extname(import.meta.filename)}`));
    preload.searchParams.set("dir", memoryDir());
    const taskEnv = memoryLimited() ? withPreload(env, preload.href) : env;
    const child = startAttached(turboBin.exe, [...turboBin.prefixArgs, "run", ...options], root, "inherit", taskEnv);
    return await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
  } finally {
    if (legacy) fs.rmSync(legacy.directory, { recursive: true, force: true });
  }
}
