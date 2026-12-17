import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TargetLang } from "../config.ts";
import { formatStamp, onPath } from "../run.ts";
import { PYTEST_CONFIG_FILES } from "../testing/python-evidence.ts";

// eslint-disable-next-line no-control-regex
export function stampText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function stampLang(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim().toLowerCase()
}

export function sameEntries(a: readonly [string, string][], b: readonly [string, string][]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (stampText(a[i][0]) !== stampText(b[i][0]) || stampText(a[i][1]) !== stampText(b[i][1])) return false;
  return true;
}

export const POLYGLOT_TARGET_MANIFESTS: Readonly<Partial<Record<TargetLang, readonly string[]>>> = {
  rust: ["Cargo.toml"],
  python: ["pyproject.toml"],
  solidity: ["foundry.toml", "remappings.txt"],
  solana: ["Anchor.toml", "Cargo.toml", "codama.json"],
  swift: ["Package.swift"],
  kotlin: ["build.gradle.kts", "build.gradle", "settings.gradle.kts", "settings.gradle"],
};

const RUST_SKIP = new Set(["target", ".git", "node_modules", ".spec-cache", ".turbo"]);
const RUST_CONFIG_FILES = new Set([
  "Cargo.toml",
  "Cargo.lock",
  "clippy.toml",
  ".clippy.toml",
  "rustfmt.toml",
  ".rustfmt.toml",
  "deny.toml",
  "rust-toolchain.toml",
  "rust-toolchain",
]);
const PYTHON_SKIP = new Set([
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
  ".mypy_cache",
  ".hypothesis",
  ".ty_cache",
  ".spec-cache",
  ".turbo",
  "dist",
  "build",
  ".git",
  "node_modules",
]);
const PYTHON_ROOT_FILES = [
  "pyproject.toml",
  "uv.lock",
  "poetry.lock",
  "requirements.txt",
  "pyrightconfig.json",
  "ruff.toml",
  ".ruff.toml",
  "mypy.ini",
  ".mypy.ini",
  "pytest.ini",
  "setup.cfg",
  "conftest.py",
  "ty.toml",
] as const;

export function isPythonInput(name: string): boolean {
  name = stampText(name);
  return /\.(?:pyi?|html?|[cm]?js|css|jinja2?|j2)$/i.test(name)
    || PYTEST_CONFIG_FILES.has(name) || name === "_vibestack.semgrep.yml";
}

const INHERITED_PYTEST_FILES = [...PYTEST_CONFIG_FILES, "conftest.py"];

export function inheritedPytestFiles(root: string, ownerDir: string): string[] {
  root = stampText(root); ownerDir = stampText(ownerDir);
  const project = path.resolve(root);
  const inherited: string[] = [];
  for (let current = path.resolve(ownerDir); current !== project && current !== path.dirname(current);) {
    current = path.dirname(current);
    for (const name of INHERITED_PYTEST_FILES) {
      const file = path.join(current, name);
      if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) inherited.push(file);
    }
  }
  return inherited;
}

const SOLIDITY_SKIP = new Set(["out", "cache", "broadcast", "lib", ".git", "node_modules", ".spec-cache", ".turbo"]);
const SOLANA_SKIP = new Set(["target", ".anchor", "test-ledger", ".git", "node_modules", ".spec-cache", ".turbo"]);
const SWIFT_SKIP = new Set([".build", ".swiftpm", "DerivedData", ".git", "node_modules"]);
const KOTLIN_SKIP = new Set([".gradle", "build", ".git", "node_modules"]);

const RUST_ENV = [
  "VIBESTACK_OFFLINE", "CARGO_NET_OFFLINE", "CARGO_BUILD_TARGET", "CARGO_ENCODED_RUSTFLAGS", "RUSTFLAGS", "RUSTUP_TOOLCHAIN", "RUSTUP_HOME",
  "RUSTC", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "RUSTDOCFLAGS", "KANI_HOME", "CARGO_HOME",
  "CARGO_BUILD_RUSTFLAGS", "CARGO_BUILD_RUSTC", "CARGO_BUILD_RUSTC_WRAPPER", "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER",
  "CARGO_ENCODED_RUSTDOCFLAGS", "RUSTDOC", "RUSTC_BOOTSTRAP",
];
const PYTHON_ENV = [
  "PYENV_VERSION", "PYTHONPATH", "PYTHONHOME", "PYTHONOPTIMIZE", "VIRTUAL_ENV", "UV_PROJECT_ENVIRONMENT", "UV_PYTHON",
  "PYTHONHASHSEED", "PYTHONNOUSERSITE", "MYPYPATH", "RUFF_CONFIG",
];

export function pageEnvironment(): string {
  const keys = ["VIBESTACK_EXPLORE_DEV", ...Object.keys(process.env).filter((key) => key.startsWith("VITE_")).sort()];
  return createHash("sha256").update(JSON.stringify(keys.map((key) => [key, process.env[key]]))).digest("hex");
}

export function targetEnvironment(lang: TargetLang, tests = true): string {
  lang = stampLang(lang) as TargetLang;
  const keys = lang === "rust" || lang === "solana"
    ? [...RUST_ENV, ...Object.keys(process.env).filter((key) =>
      /^CARGO_TARGET_\w+_(?:LINKER|RUNNER|RUSTFLAGS|RUSTDOCFLAGS)$/.test(key)
      || (/^CARGO_PROFILE_/.test(key) && (tests || !key.startsWith("CARGO_PROFILE_TEST_")))
      || (tests && /^(?:NEXTEST|PROPTEST|RUST_TEST)_/.test(key))).sort()]
    : lang === "python"
      ? [...PYTHON_ENV, ...(tests ? ["PYTEST_ADDOPTS", "HYPOTHESIS_PROFILE", "PYTEST_PLUGINS", "PYTEST_DISABLE_PLUGIN_AUTOLOAD"] : [])]
      : [];
  if (tests) keys.push("VIBESTACK_NIGHTLY");
  return createHash("sha256").update(JSON.stringify(keys.map((key) => [key, process.env[key]]))).digest("hex");
}

export const RUST_BINS = ["rustc", "cargo", "cargo-clippy", "rustfmt", "cargo-nextest", "cargo-audit", "cargo-deny", "cargo-kani", "verus"] as const;
export const PYTHON_BINS = ["python", "python3", "uv", "ruff", "pyright", "basedpyright", "ty", "mypy", "pytest", "semgrep", "crosshair", "pip-audit"] as const;
const SOLIDITY_BINS = ["forge", "anvil", "halmos", "kontrol", "slither", "aderyn"] as const;
const SOLANA_BINS = ["rustc", "cargo", "cargo-build-sbf", "anchor", "cargo-nextest", "trident", "cargo-kani", "cargo-audit", "cargo-deny"] as const;
const SWIFT_BINS = ["swift", "swiftc", "swiftlint", "swift-format"] as const;
const KOTLIN_BINS = ["gradle", "kotlinc", "java", "ktlint", "detekt"] as const;

function isExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function locateExecutable(name: string, extraDirs: readonly string[] = [], preferExtra = false): string | undefined {
  const candidates = process.platform === "win32" ? [`${name}.exe`, name] : [name];
  const fromExtra = () => {
    for (const dir of extraDirs) {
      for (const file of candidates) {
        const full = path.join(dir, file);
        if (isExecutableFile(full)) return full;
      }
    }
    return undefined;
  };
  return preferExtra ? (fromExtra() ?? onPath(name)) : (onPath(name) ?? fromExtra());
}

function walkMatchingFiles(
  rootDir: string,
  skipDirs: ReadonlySet<string>,
  matchFile: (name: string) => boolean,
  skipHiddenDirs = false,
  links?: string[],
): string[] {
  const collected: string[] = [];
  const visit = (dir: string) => {
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (item.isDirectory()) {
        if (skipDirs.has(item.name) || (skipHiddenDirs && item.name.startsWith("."))) continue;
        visit(path.join(dir, item.name));
      } else if (item.isFile() && matchFile(item.name)) {
        collected.push(path.join(dir, item.name));
      } else if (item.isSymbolicLink() && links && !skipDirs.has(item.name) && !(skipHiddenDirs && item.name.startsWith(".") && !matchFile(item.name))) {
        links.push(path.join(dir, item.name));
      }
    }
  };
  visit(rootDir);
  return collected;
}

function stampPaths(
  root: string,
  files: readonly string[],
  clock?: { maxCtimeMs: number },
  genPrefixes?: readonly string[],
  bins?: readonly { readonly name: string; readonly path: string | undefined }[],
  links?: readonly string[],
): [string, string][] {
  const out: [string, string][] = [];
  for (const file of links ?? []) {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (stat) out.push([`link:${path.relative(root, file).replaceAll(path.sep, "/")}`, formatStamp(stat)]);
  }
  for (const file of files) {
    try {
      const stat = fs.statSync(file, { bigint: true });
      const resolved = clock && genPrefixes?.length ? path.resolve(file) : undefined;
      if (clock && (!genPrefixes?.length || !genPrefixes.some((prefix) => resolved!.startsWith(prefix)))) {
        const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
        if (ctimeMs > clock.maxCtimeMs) clock.maxCtimeMs = ctimeMs;
      }
      out.push([path.relative(root, file).replaceAll(path.sep, "/"), formatStamp(stat)]);
    } catch {
      continue;
    }
  }
  if (bins) {
    for (const { name, path: binPath } of bins) {
      if (!binPath) continue;
      try {
        const stat = fs.statSync(binPath, { bigint: true });
        if (clock) clock.maxCtimeMs = Math.max(clock.maxCtimeMs, Number(stat.ctimeNs) / 1e6);
        out.push([`bin:${name}`, formatStamp(stat)]);
      } catch {
        continue;
      }
    }
  }
  return out;
}

function solanaIdlPaths(ownerDir: string): string[] {
  const paths = new Set<string>();
  const codamaPath = path.join(ownerDir, "codama.json");
  if (fs.existsSync(codamaPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(codamaPath, "utf8")) as { idl?: unknown };
      if (typeof parsed.idl === "string") {
        const resolved = path.resolve(ownerDir, parsed.idl);
        if (fs.existsSync(resolved)) paths.add(resolved);
      }
    } catch {
      // ignore invalid JSON during fast-stamp collection
    }
  }
  const targetIdl = path.join(ownerDir, "target", "idl");
  if (fs.existsSync(targetIdl)) {
    for (const entry of fs.readdirSync(targetIdl).sort()) {
      if (entry.endsWith(".json")) paths.add(path.join(targetIdl, entry));
    }
  }
  const rootIdl = path.join(ownerDir, "idl.json");
  if (fs.existsSync(rootIdl)) paths.add(rootIdl);
  return [...paths];
}

export function rustSettingsFiles(ownerDir: string, tests = false): string[] {
  ownerDir = stampText(ownerDir);
  const rustup = process.env.RUSTUP_HOME || path.join(os.homedir(), ".rustup");
  const cargo = process.env.CARGO_HOME || path.join(os.homedir(), ".cargo");
  const hashes = path.join(rustup, "update-hashes");
  const files = [path.join(rustup, "settings.toml"), path.join(cargo, "config.toml"), path.join(cargo, "config")];
  if (tests) {
    files.push(path.join(ownerDir, ".config", "nextest.toml"), path.join(ownerDir, "gen", ".config", "nextest.toml"));
    if (process.env.NEXTEST_USER_CONFIG_FILE) files.push(path.resolve(ownerDir, process.env.NEXTEST_USER_CONFIG_FILE));
  }
  if (fs.existsSync(hashes)) for (const name of fs.readdirSync(hashes).sort()) files.push(path.join(hashes, name));
  for (let dir = path.resolve(ownerDir); ; dir = path.dirname(dir)) {
    for (const name of ["rust-toolchain.toml", "rust-toolchain", ".cargo/config.toml", ".cargo/config"]) files.push(path.join(dir, name));
    if (path.dirname(dir) === dir) break;
  }
  return files.filter((f) => fs.existsSync(f));
}

export function collectTargetFastStamps(
  lang: TargetLang,
  ownerDir: string,
  root: string,
  clock?: { maxCtimeMs: number },
): readonly [string, string][] {
  lang = stampLang(lang) as TargetLang; ownerDir = stampText(ownerDir); root = stampText(root);
  if (!fs.existsSync(ownerDir)) return [];
  const home = os.homedir();
  const genPrefix = `${path.resolve(ownerDir, "gen")}${path.sep}`;
  switch (lang) {
    case "rust": {
      const extraDirs = [path.join(process.env.CARGO_HOME || path.join(home, ".cargo"), "bin"), path.join(home, ".local", "bin")];
      const links: string[] = [];
      const walked = walkMatchingFiles(ownerDir, RUST_SKIP, (n) => n.endsWith(".rs") || RUST_CONFIG_FILES.has(n), false, links);
      const files = [...new Set([...walked, ...rustSettingsFiles(ownerDir, true)])].sort((a, b) => a.localeCompare(b));
      return stampPaths(root, files, clock, [genPrefix], RUST_BINS.map((name) => ({ name, path: locateExecutable(name, extraDirs) })), links);
    }
    case "python": {
      const venvBin = path.join(ownerDir, ".venv", process.platform === "win32" ? "Scripts" : "bin");
      const extraDirs = [venvBin, path.join(root, ".venv", process.platform === "win32" ? "Scripts" : "bin"), path.join(home, ".local", "bin")];
      const rootFiles = [
        ...inheritedPytestFiles(root, ownerDir),
        ...PYTHON_ROOT_FILES.map((n) => path.join(ownerDir, n)),
        path.join(ownerDir, ".venv", "pyvenv.cfg"),
        path.join(root, ".venv", "pyvenv.cfg"),
      ].filter((f) => fs.existsSync(f));
      const links: string[] = [];
      const walked = walkMatchingFiles(ownerDir, PYTHON_SKIP, isPythonInput, true, links);
      const unique = [...new Set([...rootFiles, ...walked])].sort((a, b) => a.localeCompare(b));
      return stampPaths(root, unique, clock, [genPrefix], PYTHON_BINS.map((name) => ({ name, path: locateExecutable(name, extraDirs, true) })), links);
    }
    case "solidity": {
      const extraDirs = [
        path.join(home, ".foundry", "bin"),
        path.join(process.env.CARGO_HOME || path.join(home, ".cargo"), "bin"),
        path.join(home, ".local", "bin"),
        "/opt/miniconda3/bin",
      ];
      const solGenPrefixes = [
        genPrefix,
        `${path.resolve(ownerDir, "src", "gen")}${path.sep}`,
        `${path.resolve(ownerDir, "test", "gen")}${path.sep}`,
      ];
      const files = walkMatchingFiles(ownerDir, SOLIDITY_SKIP, (n) => n.endsWith(".sol") || n === "foundry.toml" || n === "remappings.txt" || n === ".gitmodules");
      return stampPaths(root, files, clock, solGenPrefixes, SOLIDITY_BINS.map((name) => ({ name, path: locateExecutable(name, extraDirs) })));
    }
    case "solana": {
      const extraDirs = [
        path.join(process.env.CARGO_HOME || path.join(home, ".cargo"), "bin"),
        path.join(home, ".local", "share", "solana", "install", "active_release", "bin"),
      ];
      const walked = walkMatchingFiles(
        ownerDir,
        SOLANA_SKIP,
        (n) => n.endsWith(".rs") || RUST_CONFIG_FILES.has(n) || n === "Anchor.toml" || n === "Trident.toml" || n === "codama.json" || n.endsWith("_spec_meta.json"),
      );
      const files = [...new Set([...walked, ...rustSettingsFiles(ownerDir), ...solanaIdlPaths(ownerDir)])].sort((a, b) => a.localeCompare(b));
      return stampPaths(root, files, clock, [genPrefix], SOLANA_BINS.map((name) => ({ name, path: locateExecutable(name, extraDirs) })));
    }
    case "swift": {
      const files = walkMatchingFiles(ownerDir, SWIFT_SKIP, (n) => n.endsWith(".swift") || n === "Package.swift" || n === "Package.resolved" || n === ".swiftlint.yml");
      return stampPaths(root, files, clock, [genPrefix], SWIFT_BINS.map((name) => ({ name, path: locateExecutable(name) })));
    }
    case "kotlin": {
      const files = walkMatchingFiles(ownerDir, KOTLIN_SKIP, (n) => n.endsWith(".kt") || n.endsWith(".kts") || n === "build.gradle" || n === "settings.gradle" || n === "gradle.lockfile" || n === "detekt.yml");
      return stampPaths(root, files, clock, [genPrefix], KOTLIN_BINS.map((name) => ({ name, path: locateExecutable(name) })));
    }
    case "vibelang":
    case "ts":
    case "specs-only":
      return [];
  }
}
