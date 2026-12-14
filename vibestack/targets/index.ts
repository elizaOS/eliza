import { detectOwnerLang, type TargetLang } from "../config.ts";
import type { TargetBackend } from "./types.ts";

export { detectOwnerLang };
export type * from "./types.ts";

export const REGISTERED_TARGET_LANGS = [
  "vibelang",
  "ts",
  "rust",
  "python",
  "solidity",
  "solana",
  "swift",
  "kotlin",
] as const;

export type BuiltinTargetLang = (typeof REGISTERED_TARGET_LANGS)[number];

export const TARGET_LABELS: Readonly<Record<BuiltinTargetLang, string>> = {
  vibelang: "VibeLang",
  ts: "TypeScript",
  rust: "Rust",
  python: "Python",
  solidity: "Solidity (Foundry)",
  solana: "Solana (Anchor / Codama)",
  swift: "Swift",
  kotlin: "Kotlin",
};

const TARGET_LOADERS: Readonly<Record<BuiltinTargetLang, () => Promise<TargetBackend>>> = {
  vibelang: async () => (await import("./ts.ts")).vibelangTarget,
  ts: async () => (await import("./ts.ts")).tsTarget,
  rust: async () => (await import("./rust.ts")).rustTarget,
  python: async () => (await import("./python.ts")).pythonTarget,
  solidity: async () => (await import("./solidity.ts")).solidityTarget,
  solana: async () => (await import("./solana.ts")).solanaTarget,
  swift: async () => (await import("./swift.ts")).swiftTarget,
  kotlin: async () => (await import("./kotlin.ts")).kotlinTarget,
};

const registry = new Map<TargetLang, TargetBackend>();
const pendingLoads = new Map<TargetLang, Promise<TargetBackend | undefined>>();

const BASE_CODE_EXTENSIONS = [
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".vibe", ".vibex", ".rs", ".py", ".pyi", ".sol", ".swift", ".kt", ".kts",
] as const;

const BASE_IGNORE_DIRS = [
  "node_modules", "dist", "build", "out", "coverage", "storybook-static",
  "__traces__", "__screenshots__", "target", ".venv", "__pycache__",
  ".pytest_cache", "cache", "broadcast", "lib", ".anchor", "test-ledger",
  ".build", ".gradle", ".vibe", ".turbo",
] as const;

function isBuiltinTargetLang(id: TargetLang): id is BuiltinTargetLang {
  return Object.hasOwn(TARGET_LOADERS, id);
}

export function hasTarget(id: TargetLang): boolean {
  return registry.has(id) || isBuiltinTargetLang(id);
}

export function registerTarget(backend: TargetBackend): void {
  registry.set(backend.id, backend);
}

export function unregisterTarget(id: TargetLang): void {
  registry.delete(id);
}

export function getTarget(id: TargetLang): TargetBackend | undefined {
  return registry.get(id);
}

export function requireTarget(id: TargetLang): TargetBackend {
  const found = registry.get(id);
  if (found) return found;
  if (isBuiltinTargetLang(id)) {
    throw new Error(`target backend "${id}" is not loaded yet; call loadTarget("${id}") first`);
  }
  throw new Error(`unsupported Vibestack target language "${id}"`);
}

export async function loadTarget(id: TargetLang): Promise<TargetBackend | undefined> {
  const cached = registry.get(id);
  if (cached) return cached;
  if (!isBuiltinTargetLang(id)) return undefined;
  let inflight = pendingLoads.get(id);
  if (!inflight) {
    inflight = TARGET_LOADERS[id]()
      .then((backend) => {
        if (!registry.has(id)) registry.set(id, backend);
        return registry.get(id);
      })
      .finally(() => {
        pendingLoads.delete(id);
      });
    pendingLoads.set(id, inflight);
  }
  return inflight;
}

export async function ensureTargetsLoaded(langs: Iterable<TargetLang>): Promise<void> {
  const needed = new Set<TargetLang>();
  for (const lang of langs) {
    if (!registry.has(lang) && isBuiltinTargetLang(lang)) needed.add(lang);
  }
  if (!needed.size) return;
  await Promise.all([...needed].map((lang) => loadTarget(lang)));
}

export function listTargets(): readonly TargetBackend[] {
  return [...registry.values()];
}

export function allTargets(): readonly TargetBackend[] {
  return listTargets();
}

export function allCodeExtensions(): ReadonlySet<string> {
  const exts = new Set<string>(BASE_CODE_EXTENSIONS);
  for (const backend of registry.values()) {
    for (const ext of backend.extensions) exts.add(ext);
  }
  return exts;
}

export function allIgnoreDirs(): ReadonlySet<string> {
  const dirs = new Set<string>(BASE_IGNORE_DIRS);
  for (const backend of registry.values()) {
    for (const dir of backend.ignoreDirs) dirs.add(dir);
  }
  return dirs;
}
