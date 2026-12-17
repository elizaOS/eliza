import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { entry, recall, store } from "../cache.ts";
import { cacheDirectory, type TargetLang } from "../config.ts";
import { sameEntries } from "./stamps.ts";
import { effectAdapterTs, everyKindsTs } from "../gen/effect-ts.ts";
import { reactHook } from "../gen/react.ts";
import { plainStoreTs } from "../gen/store-ts.ts";
import { effectAdapterVibe } from "../gen/vibe.ts";
import { run } from "../run.ts";
import { replay } from "../simulate.ts";
import { packageVersion } from "../toolchain.ts";
import { configuredSnapshot, fileDigestIfExists, manifest, pruneSidecars, readValidTypecheckReceipt, testInputs, watchStamp, writeTypecheckReceipt, type WatchedPath } from "../util.ts";
import type { EmitContext, EmitResult, EmittedFile, ReplayRequest, StageOutcome, TargetBackend, TargetFingerprint, TypecheckRequest } from "./types.ts";

const MACHINE_TEXT = fs.readFileSync(path.join(import.meta.dirname, "..", "machine.ts"), "utf8");
const CONFORMANCE_TEXT = fs.readFileSync(path.join(import.meta.dirname, "..", "conformance.ts"), "utf8");

interface TypecheckCache {
  read: [string, string][];
  configured: [string, string][];
  safeSkip: boolean;
  watched: [string, string, boolean?][];
}

// eslint-disable-next-line no-control-regex
export function tsOwnerText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function tsOwnerSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const tsOwnerValueIdFields = new Set(["name", "lang", "compiler", "type", "kind", "source"])
const tsOwnerValueSourceFields = new Set([])
export function tsOwnerValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (tsOwnerValueIdFields.has(field)) return tsOwnerText(value)
    if (tsOwnerValueSourceFields.has(field)) return tsOwnerSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(tsOwnerValue(item, depth + 1, seen, field))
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
      const clean = tsOwnerText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (tsOwnerValueIdFields.has(field) || tsOwnerValueSourceFields.has(field)) ? field : clean
      const cleaned = tsOwnerValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function tsOwnerName(value: unknown): string {
  return typeof value === "string" ? tsOwnerText(value) : ""
}

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vibe", ".vibex"] as const;
const TS_MANIFESTS = ["package.json"] as const;
const TS_LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock"] as const;
const TS_IGNORE_DIRS = ["node_modules", "dist", ".vibe", ".turbo"] as const;

function packageHasReact(ownerDir: string): boolean {
  const pkg = manifest(ownerDir);
  return ["dependencies", "devDependencies", "peerDependencies"].some((kind) => Boolean(pkg[kind]?.react));
}

function conformanceStub(name: string, source: string): string {
  return [
    `// Generated from ${source}; do not edit. What test/drivers/${name}.ts exports, as \`driver\` and \`options\`.`,
    `import type * as oracle from "./${name}.ts";`,
    `import type { Driver as Reaching, Options as Choosing } from "./_conformance.ts";`,
    `type State = typeof oracle.initial;`,
    `type Event = Parameters<typeof oracle.step>[1];`,
    `export type Driver<V = State> = Reaching<Event, V>;`,
    `export type Options<V = State> = Choosing<State, V, Event>;`,
    ``,
  ].join("\n");
}

function emitTsOwner(ctx: EmitContext): EmitResult {
  const files: EmittedFile[] = [];
  const specsByName = new Map(ctx.specs.map((s) => [tsOwnerText(s.name), s]));
  const modelsToEmit = ctx.needed
    .map((name) => ({ name: tsOwnerText(name), spec: specsByName.get(tsOwnerText(name)), model: ctx.models.get(name) ?? ctx.models.get(tsOwnerText(name)) }))
    .filter((item): item is { name: string; spec: NonNullable<typeof item.spec>; model: NonNullable<typeof item.model> } =>
      Boolean(item.spec && item.model && !item.model.kind));

  if (!modelsToEmit.length) return { files };

  files.push({ path: "package.json", content: `${JSON.stringify({ type: "module" })}\n` });
  files.push({ path: "_machine.ts", content: MACHINE_TEXT });

  let wroteConformanceRuntime = false;
  const hasReact = typeof ctx.owner.faces.react === "string" && tsOwnerText(ctx.owner.faces.react) === "auto" ? packageHasReact(ctx.ownerDir) : ctx.owner.faces.react;
  const isVibe = tsOwnerText(ctx.owner.lang) === "vibelang";

  for (const { name, spec, model } of modelsToEmit) {
    files.push({ path: `${name}.ts`, content: model.ts });
    if (model.stateType && model.transitions.length) {
      if (!wroteConformanceRuntime) {
        files.push({ path: "_conformance.ts", content: CONFORMANCE_TEXT });
        wroteConformanceRuntime = true;
      }
      files.push({ path: `${name}.conformance.ts`, content: conformanceStub(name, spec.file) });
    }
    if (isVibe) {
      if (ctx.owner.faces.effect) {
        files.push({ path: `${name}.effect.vibe`, content: effectAdapterVibe(name, spec.file, model.ts, ctx.namespace) });
      }
    } else {
      if (ctx.owner.faces.effect) {
        files.push({ path: `${name}.effect.ts`, content: effectAdapterTs(name, spec.file, model.ts, ctx.namespace) });
      }
      if (ctx.owner.faces.store) {
        files.push({ path: `${name}.store.ts`, content: plainStoreTs(name, spec.file, model.ts) });
      }
    }
    if (hasReact) {
      const hook = reactHook(name, spec.file, model.ts, ctx.owner.runtime, isVibe ? "vibelang" : "ts");
      if (hook) files.push({ path: `${name}.react.ts`, content: hook });
    }
    const kindsFile = everyKindsTs(name, spec.file, ctx.held?.get(name));
    if (kindsFile) files.push({ path: `${name}.kinds.ts`, content: kindsFile });
  }

  return { files };
}

async function typecheckTsOwner(req: TypecheckRequest): Promise<StageOutcome | undefined> {
  const { root, ownerDir, dirPrefix, owner, memory } = req;
  if (!fs.existsSync(path.join(ownerDir, "tsconfig.json"))) return undefined;
  const compiler: "vibelang" | "tsc" = tsOwnerText(owner.stages.types) === "tsc" ? "tsc" : "vibelang";
  const contents = (files: string[]) => files.map((file): [string, string] => [path.relative(root, file), fileDigestIfExists(file)]);
  const matches = (saved: [string, string][]) => saved.every(([rel, expected]) => fileDigestIfExists(path.join(root, rel)) === expected);
  const stamps = (paths: readonly WatchedPath[]) => paths.map((entryItem): [string, string, boolean?] =>
    entryItem.shallow ? [path.relative(root, entryItem.path), watchStamp(entryItem.path, true), true] : [path.relative(root, entryItem.path), watchStamp(entryItem.path)]);
  const absOf = (entries: readonly [string, string][]) => entries.map(([rel]) => path.resolve(root, rel));
  const inputs = testInputs(ownerDir, "normal", "types");
  if (!memory.fresh && inputs !== undefined) {
    const receipt = readValidTypecheckReceipt(ownerDir, compiler, inputs);
    if (receipt) {
      return {
        ok: true,
        summary: "application typechecks against the generated contract",
        cacheable: receipt.safeSkip,
        extraFiles: receipt.configuredFiles,
      };
    }
  }
  const kept = inputs === undefined ? undefined : await entry(root, "types", dirPrefix, { format: "types-v4", compiler, inputs });
  const passed = kept && recall<TypecheckCache>(memory, kept);
  if (passed && matches(passed.read)) {
    if (passed.safeSkip
      && matches(passed.configured)
      && passed.watched.every(([rel, expected, shallow]) => watchStamp(path.join(root, rel), shallow) === expected)) {
      return {
        ok: true,
        summary: "application typechecks against the generated contract",
        detail: "",
        cacheable: true,
        extraFiles: [...absOf(passed.read), ...absOf(passed.configured)],
      };
    }
    const snapshot = configuredSnapshot(ownerDir);
    if (sameEntries(passed.configured, contents(snapshot.files))) {
      return {
        ok: true,
        summary: "application typechecks against the generated contract",
        detail: "",
        cacheable: snapshot.safeSkip,
        extraFiles: [...absOf(passed.read), ...snapshot.files],
      };
    }
  }
  if (compiler === "vibelang") pruneSidecars(ownerDir);
  const r = await run(compiler, ["--noEmit", "--listFiles", "-p", "."], ownerDir);
  const lines = r.out.split("\n");
  const localCache = new Map<string, boolean>();
  const local = (line: string) => {
    let hit = localCache.get(line);
    if (hit === undefined) {
      hit = path.isAbsolute(line) && fs.existsSync(line);
      localCache.set(line, hit);
    }
    return hit;
  };
  let cacheable = false;
  let extraFiles: string[] = [];
  if (r.ok && kept) {
    const snapshot = configuredSnapshot(ownerDir);
    const readFiles = lines.filter((line) => local(line) && !line.split(/[\\/]/).includes("node_modules"));
    store(memory, kept, {
      read: contents(readFiles),
      configured: contents(snapshot.files),
      safeSkip: snapshot.safeSkip,
      watched: stamps(snapshot.watched),
    } satisfies TypecheckCache);
    try { writeTypecheckReceipt(ownerDir, compiler, readFiles); } catch { /* optional receipt */ }
    cacheable = snapshot.safeSkip;
    extraFiles = [...readFiles, ...snapshot.files];
  }
  const out = lines.filter((line) => !line.startsWith("bundled:///") && !local(line)).join("\n").trim();
  return {
    ok: r.ok,
    summary: r.ok ? "application typechecks against the generated contract" : "application does not fit the generated contract",
    detail: out,
    cacheable,
    extraFiles,
  };
}

async function replayTsOwner(req: ReplayRequest): Promise<StageOutcome> {
  const oracleFile = path.join(cacheDirectory(req.root), "oracle", `${req.spec.name}.ts`);
  const ownerGenFile = path.join(req.ownerDir, "gen", `${req.spec.name}.ts`);
  const file = fs.existsSync(oracleFile) ? oracleFile : ownerGenFile;
  if (!fs.existsSync(file)) {
    return { ok: false, summary: `no generated TypeScript module found for ${req.spec.name}` };
  }
  try {
    const domain = await import(pathToFileURL(file).href);
    for (const trace of req.traces) replay(domain, [...trace], req.model);
    return {
      ok: true,
      summary: `generated TypeScript agrees with Quint on ${req.traces.length} traces`,
    };
  } catch (error) {
    return {
      ok: false,
      summary: "this is a bug in the generator (vibestack/gen.ts, vibestack/gen/), not in the spec",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function createTsTarget(id: Extract<TargetLang, "vibelang" | "ts">, label: string): TargetBackend {
  return {
    id,
    label,
    mode: "native-core",
    extensions: TS_EXTENSIONS,
    manifestFiles: TS_MANIFESTS,
    lockFiles: TS_LOCKFILES,
    ignoreDirs: TS_IGNORE_DIRS,
    emitOwner: emitTsOwner,
    replay: replayTsOwner,
    typecheck: typecheckTsOwner,
    fingerprint(_ownerDir: string): Promise<TargetFingerprint> {
      const pkg = id === "vibelang" ? "vibelang" : "typescript";
      const version = packageVersion(pkg) || "unknown";
      return Promise.resolve({ id, version });
    },
    inputFingerprint(ownerDir, kind, mode) {
      return testInputs(ownerDir, mode, kind);
    },
    isTestFile(relPosixPath) {
      return /^test\/(?!drivers\/).*\.test\.[^/.]+$/.test(relPosixPath);
    },
  };
}

export const vibelangTarget: TargetBackend = createTsTarget("vibelang", "VibeLang");
export const tsTarget: TargetBackend = createTsTarget("ts", "TypeScript");
