import fs from "node:fs";
import path from "node:path";
import type { CommandOverride, RemoteProject } from "./project.ts";

export type TargetPresetId = "node" | "rust" | "python" | "foundry" | "solana";

export const TARGET_PRESETS: Readonly<Record<TargetPresetId, RemoteProject>> = {
  node: {
    setup: ["pnpm install --frozen-lockfile --prefer-offline"],
    setupInputs: ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json", ".npmrc", "patches/**"],
    lazyOutputs: ["gen/traces/**", "**/gen/traces/**"],
    memoryGb: 6,
    cpus: 4,
  },
  rust: {
    setup: ["cargo fetch --locked"],
    setupInputs: ["Cargo.toml", "Cargo.lock", "**/Cargo.toml", "rust-toolchain.toml"],
    lazyOutputs: ["target/**", "**/target/**", "gen/traces/**", "**/gen/traces/**"],
    provision: ["which sccache || cargo install sccache --locked"],
    env: ["RUSTC_WRAPPER=sccache", "CARGO_INCREMENTAL=0"],
    memoryGb: 8,
  },
  python: {
    setup: ["uv sync --frozen"],
    setupInputs: ["pyproject.toml", "uv.lock", ".python-version", "**/pyproject.toml"],
    lazyOutputs: [".venv/**", "**/.venv/**", "**/__pycache__/**", "gen/traces/**", "**/gen/traces/**"],
    provision: ["which uv || curl -LsSf https://astral.sh/uv/install.sh | sh"],
    memoryGb: 6,
  },
  foundry: {
    setup: ["forge install --no-commit"],
    setupInputs: ["foundry.toml", "remappings.txt", ".gitmodules"],
    lazyOutputs: ["out/**", "cache/**", "**/out/**", "**/cache/**", "gen/traces/**", "**/gen/traces/**"],
    provision: ["which forge || foundryup", "which halmos || uv tool install halmos"],
    memoryGb: 8,
  },
  solana: {
    setup: ["cargo fetch --locked"],
    setupInputs: ["Anchor.toml", "Cargo.toml", "Cargo.lock", "**/Cargo.toml"],
    lazyOutputs: ["target/**", "**/target/**", "gen/traces/**", "**/gen/traces/**"],
    provision: ["which solana || true", "which cargo-build-sbf || true"],
    memoryGb: 10,
    cpus: 4,
  },
};

function dedupConcat(lists: readonly (readonly string[] | undefined)[]): string[] | undefined {
  let sawAny = false;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (list === undefined) continue;
    sawAny = true;
    for (const item of list) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return sawAny ? out : undefined;
}

function maxPositive(values: readonly (number | undefined)[]): number | undefined {
  let best: number | undefined;
  for (const value of values) {
    if (value !== undefined) best = best === undefined ? value : Math.max(best, value);
  }
  return best;
}

/** Union-merge target preset layers: deduplicates string arrays and takes `Math.max` for memory/cpus. */
export function mergePresetLayers(layers: readonly RemoteProject[]): RemoteProject {
  if (layers.length === 0) return {};
  const merged: RemoteProject = {};
  const memoryGb = maxPositive(layers.map((layer) => layer.memoryGb));
  if (memoryGb !== undefined) merged.memoryGb = memoryGb;
  const cpus = maxPositive(layers.map((layer) => layer.cpus));
  if (cpus !== undefined) merged.cpus = cpus;

  const listKeys = ["include", "outputs", "lazyOutputs", "env", "setup", "setupInputs", "provision", "provisionInputs", "start"] as const;
  for (const key of listKeys) {
    const combined = dedupConcat(layers.map((layer) => layer[key]));
    if (combined !== undefined) merged[key] = combined;
  }

  const commands: Record<string, CommandOverride> = {};
  for (const layer of layers) {
    for (const [name, override] of Object.entries(layer.commands ?? {})) {
      commands[name] = { ...commands[name], ...override };
    }
  }
  if (Object.keys(commands).length > 0) merged.commands = commands;
  return merged;
}

const languagePreset = new Map<string, TargetPresetId>([
  ["vibelang", "node"], ["ts", "node"], ["rust", "rust"], ["python", "python"],
  ["solidity", "foundry"], ["solana", "solana"],
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function configuredOwners(root: string): Record<string, unknown> {
  try {
    const config: unknown = JSON.parse(fs.readFileSync(path.join(root, "vibestack.json"), "utf8"));
    return record(record(record(config)?.spec)?.owners) ?? {};
  } catch {
    return {};
  }
}

export function detectTargetPresets(root: string): RemoteProject {
  const resolvedRoot = path.resolve(root);
  const detected = new Set<TargetPresetId>();
  const inspectDir = (dir: string) => {
    if (fs.existsSync(path.join(dir, "package.json")) || fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) detected.add("node");
    const hasAnchor = fs.existsSync(path.join(dir, "Anchor.toml"));
    if (hasAnchor) detected.add("solana");
    if (fs.existsSync(path.join(dir, "foundry.toml"))) detected.add("foundry");
    if (fs.existsSync(path.join(dir, "Cargo.toml")) && !hasAnchor) detected.add("rust");
    if (fs.existsSync(path.join(dir, "pyproject.toml"))) detected.add("python");
  };

  inspectDir(resolvedRoot);
  for (const entry of Object.values(configuredOwners(resolvedRoot))) {
    const owner = record(entry);
    const dir = typeof entry === "string" ? entry : owner?.dir;
    if (typeof dir !== "string" || path.isAbsolute(dir)) continue;
    const ownerDir = path.resolve(resolvedRoot, dir);
    if (ownerDir !== resolvedRoot && !ownerDir.startsWith(`${resolvedRoot}${path.sep}`)) continue;
    inspectDir(ownerDir);
    const langs: unknown[] = [owner?.lang, ...(Array.isArray(owner?.targets) ? owner.targets : [])];
    for (const lang of langs) {
      const preset = typeof lang === "string" ? languagePreset.get(lang) : undefined;
      if (preset) detected.add(preset);
    }
  }

  const order: readonly TargetPresetId[] = ["node", "rust", "python", "foundry", "solana"];
  const selected = order.filter((id) => detected.has(id)).map((id) => TARGET_PRESETS[id]);
  return mergePresetLayers(selected);
}

/** Build the detected defaults, saved fallback and checked-out project's overrides in ascending precedence. */
export function resolveProjectLayers(
  root: string,
  fallback?: RemoteProject | null,
  committed?: RemoteProject | null,
  defaultProvision?: (root: string) => readonly string[],
): RemoteProject[] {
  const preset = detectTargetPresets(root);
  if (defaultProvision && fallback?.provision === undefined && committed?.provision === undefined) {
    preset.provision = dedupConcat([preset.provision, defaultProvision(root)]);
  }
  return [
    ...(Object.keys(preset).length > 0 ? [preset] : []),
    ...(fallback ? [fallback] : []),
    ...(committed ? [committed] : []),
  ];
}
