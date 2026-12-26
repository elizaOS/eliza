import fs from "node:fs";
import path from "node:path";
import type { CommandOverride, RemoteProject } from "./project.ts";

export type TargetPresetId = "node" | "rust" | "python" | "foundry" | "solana" | "swift" | "kotlin";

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
    setupInputs: ["Cargo.toml", "Cargo.lock", "**/Cargo.toml", "**/Cargo.lock", "rust-toolchain.toml", ".cargo/config.toml"],
    lazyOutputs: ["target/**", "**/target/**", "gen/traces/**", "**/gen/traces/**"],
    provision: [
      "which sccache || cargo install sccache --locked",
      "rustup component add clippy rustfmt",
      "which cargo-nextest || cargo install cargo-nextest --locked",
      "which cargo-audit || cargo install cargo-audit --locked",
    ],
    env: ["RUSTC_WRAPPER=sccache", "CARGO_INCREMENTAL=0"],
    memoryGb: 8,
    cpus: 4,
  },
  python: {
    setup: ["uv sync --frozen"],
    setupInputs: ["pyproject.toml", "uv.lock", ".python-version", "**/pyproject.toml", "**/uv.lock", "**/pyrightconfig.json", "**/ruff.toml", "**/.ruff.toml"],
    lazyOutputs: [
      ".venv/**", "**/.venv/**", "**/__pycache__/**",
      ".pytest_cache/**", "**/.pytest_cache/**",
      ".ruff_cache/**", "**/.ruff_cache/**",
      ".mypy_cache/**", "**/.mypy_cache/**",
      ".hypothesis/**", "**/.hypothesis/**",
      ".ty_cache/**", "**/.ty_cache/**",
      "gen/traces/**", "**/gen/traces/**",
    ],
    provision: [
      "which uv || curl -LsSf https://astral.sh/uv/install.sh | sh",
      "which ruff || uv tool install ruff",
    ],
    memoryGb: 6,
  },
  foundry: {
    setup: ["forge install --no-commit"],
    setupInputs: ["foundry.toml", "remappings.txt", ".gitmodules"],
    lazyOutputs: ["out/**", "cache/**", "**/out/**", "**/cache/**", "gen/traces/**", "**/gen/traces/**"],
    provision: ["which forge || foundryup"],
    memoryGb: 8,
  },
  solana: {
    setup: ["cargo fetch --locked"],
    setupInputs: ["Anchor.toml", "Cargo.toml", "Cargo.lock", "**/Cargo.toml", "**/Cargo.lock"],
    lazyOutputs: ["target/**", "**/target/**", "gen/traces/**", "**/gen/traces/**"],
    provision: [
      "which sccache || cargo install sccache --locked",
      "rustup component add clippy rustfmt",
      "which cargo-nextest || cargo install cargo-nextest --locked",
      'which solana && which cargo-build-sbf || { echo "Solana CLI (solana / cargo-build-sbf) not installed on box; install Agave CLI: https://docs.anza.xyz/cli/install" >&2; exit 1; }',
      'which anchor || echo "note: anchor CLI not installed (optional for Pinocchio; install via avm install latest)" >&2',
    ],
    memoryGb: 10,
    cpus: 4,
  },
  swift: {
    setup: [],
    setupInputs: ["Package.swift", "Package.resolved", "**/Package.swift"],
    lazyOutputs: [".build/**", "**/.build/**", "gen/traces/**", "**/gen/traces/**"],
    memoryGb: 6,
  },
  kotlin: {
    setup: [],
    setupInputs: ["build.gradle.kts", "build.gradle", "settings.gradle.kts", "settings.gradle", "gradle/libs.versions.toml"],
    lazyOutputs: [".gradle/**", "build/**", "**/build/**", "gen/traces/**", "**/gen/traces/**"],
    memoryGb: 6,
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
  ["solidity", "foundry"], ["solana", "solana"], ["swift", "swift"], ["kotlin", "kotlin"],
]);

const presetForLang = (lang: unknown) => typeof lang === "string" ? languagePreset.get(lang.trim().toLowerCase()) : undefined;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function readVibestackJson(root: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(fs.readFileSync(path.join(root, "vibestack.json"), "utf8")));
  } catch {
    return undefined;
  }
}

function stageValues(config: Record<string, unknown> | undefined, owners: Record<string, unknown>, key: "types" | "verify"): Set<string> {
  const out = new Set<string>();
  const add = (value: unknown) => { if (typeof value === "string" && value) out.add(value); };
  add(record(config?.stages)?.[key]);
  add(record(record(config?.defaults)?.stages)?.[key]);
  for (const entry of Object.values(owners)) {
    const owner = record(entry);
    if (!owner) continue;
    add(record(owner.stages)?.[key]);
    if (key === "verify") add(owner.verify);
  }
  return out;
}

export function detectTargetPresets(root: string): RemoteProject {
  const resolvedRoot = path.resolve(root);
  const detected = new Set<TargetPresetId>();
  let hasCargoLock = false;
  let hasUvLock = false;
  const pythonDirs = new Map<string, { hasLock: boolean }>();
  const inspectDir = (dir: string, relDir: string) => {
    if (fs.existsSync(path.join(dir, "package.json")) || fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) detected.add("node");
    const hasAnchor = fs.existsSync(path.join(dir, "Anchor.toml"));
    if (hasAnchor) detected.add("solana");
    if (fs.existsSync(path.join(dir, "foundry.toml"))) detected.add("foundry");
    if (fs.existsSync(path.join(dir, "Cargo.toml")) && !hasAnchor) detected.add("rust");
    if (fs.existsSync(path.join(dir, "pyproject.toml"))) {
      detected.add("python");
      pythonDirs.set(relDir, { hasLock: fs.existsSync(path.join(dir, "uv.lock")) });
    }
    if (fs.existsSync(path.join(dir, "Package.swift"))) detected.add("swift");
    if (["build.gradle.kts", "build.gradle", "settings.gradle.kts", "settings.gradle"].some((f) => fs.existsSync(path.join(dir, f)))) {
      detected.add("kotlin");
    }
    if (fs.existsSync(path.join(dir, "Cargo.lock"))) hasCargoLock = true;
    if (fs.existsSync(path.join(dir, "uv.lock"))) hasUvLock = true;
  };

  inspectDir(resolvedRoot, "");
  const config = readVibestackJson(resolvedRoot);
  const defaultLang = record(config?.defaults)?.lang;
  const defaultPreset = presetForLang(defaultLang);
  if (defaultPreset) detected.add(defaultPreset);
  const owners = record(record(config?.spec)?.owners) ?? {};
  for (const entry of Object.values(owners)) {
    const owner = record(entry);
    const dir = typeof entry === "string" ? entry : owner?.dir;
    if (typeof dir !== "string" || path.isAbsolute(dir)) continue;
    const ownerDir = path.resolve(resolvedRoot, dir);
    if (ownerDir !== resolvedRoot && !ownerDir.startsWith(`${resolvedRoot}${path.sep}`)) continue;
    const relDir = path.relative(resolvedRoot, ownerDir).split(path.sep).join("/");
    inspectDir(ownerDir, relDir);
    const langs: unknown[] = [owner?.lang, ...(Array.isArray(owner?.targets) ? owner.targets : [])];
    for (const lang of langs) {
      const preset = presetForLang(lang);
      if (preset) detected.add(preset);
    }
  }

  const typesModes = stageValues(config, owners, "types");
  const verifyModes = stageValues(config, owners, "verify");
  const order: readonly TargetPresetId[] = ["node", "rust", "python", "foundry", "solana", "swift", "kotlin"];
  const selected = order.filter((id) => detected.has(id)).map((id): RemoteProject => {
    const base = TARGET_PRESETS[id];
    if ((id === "rust" || id === "solana") && !hasCargoLock && base.setup) {
      return { ...base, setup: base.setup.map((cmd) => (cmd === "cargo fetch --locked" ? "cargo fetch" : cmd)) };
    }
    if (id === "python") {
      let setup: string[];
      if (pythonDirs.size > 0) {
        setup = [...pythonDirs.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([relDir, info]) => {
            const syncCmd = info.hasLock ? "uv sync --frozen" : "uv sync";
            return relDir ? `(cd ${JSON.stringify(relDir)} && ${syncCmd})` : syncCmd;
          });
      } else {
        setup = [hasUvLock ? "uv sync --frozen" : "uv sync"];
      }
      const wantsPyright = typesModes.has("pyright") || typesModes.has("auto") || typesModes.size === 0;
      const provision = [
        ...(base.provision ?? []),
        ...(wantsPyright ? ["which pyright || uv tool install pyright"] : []),
        ...(typesModes.has("basedpyright") ? ["which basedpyright || uv tool install basedpyright"] : []),
        ...(typesModes.has("mypy") ? ["which mypy || uv tool install mypy"] : []),
        ...(typesModes.has("ty") ? ["which ty || uv tool install ty"] : []),
        ...(verifyModes.has("crosshair") ? ["which crosshair || uv tool install crosshair-tool"] : []),
        ...(verifyModes.has("audit") ? ["which pip-audit || uv tool install pip-audit"] : []),
      ];
      return { ...base, setup, provision };
    }
    if (id === "foundry") {
      const provision = [
        ...(base.provision ?? []),
        ...(verifyModes.has("halmos") ? ["which halmos || uv tool install halmos"] : []),
        ...(verifyModes.has("slither") || verifyModes.has("audit") ? ["which slither || uv tool install slither-analyzer"] : []),
        ...(verifyModes.has("aderyn") || verifyModes.has("audit") ? ["which aderyn || cargo install aderyn --locked"] : []),
      ];
      return { ...base, provision };
    }
    return base;
  });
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
