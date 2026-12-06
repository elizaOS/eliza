import { detectOwnerLang, type TargetLang } from "../config.ts";
import { pythonTarget } from "./python.ts";
import { rustTarget } from "./rust.ts";
import { solanaTarget } from "./solana.ts";
import { solidityTarget } from "./solidity.ts";
import { tsTarget, vibelangTarget } from "./ts.ts";
import type { TargetBackend } from "./types.ts";

export { detectOwnerLang, pythonTarget, rustTarget, solanaTarget, solidityTarget, tsTarget, vibelangTarget };
export type * from "./types.ts";

const registry = new Map<TargetLang, TargetBackend>([
  [vibelangTarget.id, vibelangTarget],
  [tsTarget.id, tsTarget],
  [rustTarget.id, rustTarget],
  [pythonTarget.id, pythonTarget],
  [solidityTarget.id, solidityTarget],
  [solanaTarget.id, solanaTarget],
]);

const BASE_CODE_EXTENSIONS = [
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".vibe", ".vibex", ".rs", ".py", ".sol", ".swift", ".kt",
] as const;

const BASE_IGNORE_DIRS = [
  "node_modules", "dist", "build", "out", "coverage", "storybook-static",
  "__traces__", "__screenshots__", "target", ".venv", "__pycache__",
  ".pytest_cache", "cache", "broadcast", ".build", ".gradle",
] as const;

export function registerTarget(backend: TargetBackend): void {
  registry.set(backend.id, backend);
}

export function getTarget(id: TargetLang): TargetBackend | undefined {
  return registry.get(id);
}

export function requireTarget(id: TargetLang): TargetBackend {
  const found = registry.get(id);
  if (!found) throw new Error(`unsupported Vibestack target language "${id}"`);
  return found;
}

export function allTargets(): readonly TargetBackend[] {
  return [...registry.values()];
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
