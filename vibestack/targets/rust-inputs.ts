import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { isRecord } from "../config.ts";
import { rustCodeLines, rustIncludes, rustPathLiteral } from "../testing/rust-lex.ts";
import { cachedFileData } from "../util.ts";

export const RUST_SKIPPED_DIRS = new Set(["target", ".git", "node_modules", ".spec-cache", ".turbo"]);

function dynamicBuildScript(code: string, text: string): boolean {
  const remaining = code.replace(/\bfn\s+main\s*\(\s*\)/, "")
    .replace(/\b(?:print(?:ln)?|concat|include_str|include_bytes|env|option_env)\s*!/g, "");
  return /\b(?:use|mod|extern|env)\b|::|#|!|\b\w+\s*\(/.test(remaining) || /rerun-if-(?:env-)?changed/.test(text);
}

export function rustSourceInputs(file: string): { includes: ReturnType<typeof rustIncludes>; dynamic: "build" | "environment" | undefined } {
  return cachedFileData(file, "rustInputs", (bytes) => {
    const text = bytes.toString("utf8");
    const build = path.basename(file) === "build.rs";
    const code = build || /env|include|path/.test(text) ? rustCodeLines(text).join("\n") : "";
    let dynamic = build && dynamicBuildScript(code, text);
    for (const match of code.matchAll(/\b(?:option_)?env\s*!\s*[([{]/g)) {
      const key = rustPathLiteral(text.slice(match.index + match[0].length));
      if (!key || !/^CARGO_(?:MANIFEST_DIR|CRATE_NAME|PKG_(?:NAME|VERSION(?:_MAJOR|_MINOR|_PATCH|_PRE)?))$/.test(key)) {
        dynamic = true;
        break;
      }
    }
    return { includes: rustIncludes(text, code), dynamic: dynamic ? (build ? "build" : "environment") : undefined };
  });
}

const table = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {};

export function cargoInputs(file: string) {
  return cachedFileData(file, "cargoInputs", (bytes) => {
    const manifest = parseToml(bytes.toString("utf8"));
    const paths: string[] = [];
    let inherited = false;
    const dependencies = (deps: unknown) => {
      for (const dep of Object.values(table(deps))) {
        if (!isRecord(dep)) continue;
        if (typeof dep.path === "string") paths.push(dep.path);
        if (dep.workspace === true) inherited = true;
      }
    };
    for (const scope of [manifest, table(manifest.workspace), ...Object.values(table(manifest.target)).map(table)]) {
      for (const key of ["dependencies", "dev-dependencies", "build-dependencies", "dev_dependencies", "build_dependencies"]) dependencies(scope[key]);
    }
    const direct = paths.length;
    for (const patch of Object.values(table(manifest.patch))) dependencies(patch);
    dependencies(manifest.replace);
    const localPatch = paths.length > direct;
    const localSource = Object.values(table(manifest.source)).some((value) => {
      const source = table(value);
      return typeof source.directory === "string" || typeof source["local-registry"] === "string";
    });
    const pkg = table(manifest.package);
    if (Object.values(pkg).some((value) => table(value).workspace === true)) inherited = true;
    const workspace = pkg.workspace;
    if (typeof workspace === "string") paths.push(workspace);
    if (Array.isArray(manifest.paths)) for (const item of manifest.paths) if (typeof item === "string") paths.push(item);
    const members = table(manifest.workspace).members;
    if (Array.isArray(members)) for (const item of members) if (typeof item === "string" && !/[*?\[]/.test(item)) paths.push(item);
    const customBuild = typeof pkg.build === "string" && !/^(?:\.\/)*build\.rs$/.test(pkg.build);
    const lib = table(manifest.lib);
    const library = typeof lib.path === "string" ? lib.path : "src/lib.rs";
    const sources: string[] = [];
    for (const group of [[lib], manifest.bin, manifest.test, manifest.bench, manifest.example]) {
      if (Array.isArray(group)) for (const item of group) {
        if (isRecord(item) && typeof item.path === "string") sources.push(item.path);
      }
    }
    return { paths, inherited, workspace: isRecord(manifest.workspace), customBuild, library, sources, localPatch, localSource, configInclude: manifest.include !== undefined };
  });
}

function trackedFile(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  if (path.isAbsolute(rel) || rel.split(path.sep).some((part) => part === ".." || RUST_SKIPPED_DIRS.has(part))) return false;
  return fs.realpathSync.native(file) === path.join(fs.realpathSync.native(root), rel);
}

export function untrackedRustInput(ownerDir: string, file: string, replay = false): string | undefined {
  ownerDir = path.resolve(ownerDir);
  file = path.resolve(file);
  const rel = path.relative(ownerDir, file);
  const manifest = path.basename(file) === "Cargo.toml";
  const config = /^config(?:\.toml)?$/.test(path.basename(file)) && (path.basename(path.dirname(file)) === ".cargo"
    || (process.env.CARGO_HOME && path.dirname(file) === path.resolve(process.env.CARGO_HOME)));
  try {
    if (!manifest && !config) {
      const dynamic = file.endsWith(".rs") && rustSourceInputs(file).dynamic;
      return dynamic ? `untracked Rust ${dynamic} input in ${rel}` : undefined;
    }
    const inputs = cargoInputs(file);
    if (inputs.customBuild) return `custom Cargo build script in ${rel}`;
    if (config && (inputs.localSource || inputs.configInclude)) return `untracked Cargo source or included config in ${rel}`;
    if (replay && (inputs.localPatch || (config && inputs.paths.length))) return `local Cargo override in ${rel}`;
    const base = config ? path.dirname(path.dirname(file)) : path.dirname(file);
    if (inputs.paths.some((dir) => !trackedFile(ownerDir, path.resolve(base, dir, "Cargo.toml")))) return `external Cargo dependency in ${rel}`;
    if (inputs.sources.some((src) => !src.endsWith(".rs") || !trackedFile(ownerDir, path.resolve(base, src)))) return `untracked Cargo source in ${rel}`;
    if (inputs.inherited && !inputs.workspace) {
      for (let dir = base; dir !== ownerDir && dir !== path.dirname(dir);) {
        dir = path.dirname(dir);
        const parent = path.join(dir, "Cargo.toml");
        if (fs.existsSync(parent) && cargoInputs(parent).workspace) return untrackedRustInput(ownerDir, parent);
      }
      return `untracked Cargo workspace in ${rel}`;
    }
  } catch {
    return `cannot resolve Rust inputs in ${rel}`;
  }
  return undefined;
}
