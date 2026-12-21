import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

export const GITHUB_RELEASES_BASE = "https://github.com/lalalune/vibestack/releases";
const LATEST_RELEASE_URL = `${GITHUB_RELEASES_BASE}/latest`;
const RELEASE_TAG_PATH_RE = /\/releases\/tag\/([^/?#]+)$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const MOVING_LATEST_URL_RE = /\/lalalune\/vibestack\/releases\/latest\/download\/vibestack\.tgz(?:$|[?#])/i;

const POSITIVE_TTL_MS = 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 10 * 60 * 1000;
const COLD_PROBE_TIMEOUT_MS = 1500;
const ASYNC_FETCH_TIMEOUT_MS = 15_000;

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: string;
  readonly raw: string;
}

export type VersionDriftKind = "ok" | "minor-or-patch" | "major" | "moving-latest-url";

export interface VersionDriftOptions {
  readonly movingLatestUrl?: boolean;
  readonly zeroVerMajor?: boolean;
  readonly allowMajor?: number;
}

export interface ProjectVibestackInfo {
  readonly mode: "authoring" | "installed" | "vendored" | "none";
  readonly version?: string;
  readonly specifier?: string;
  readonly isLocalLink: boolean;
  readonly movingLatestUrl: boolean;
}

export interface VersionCacheEntry {
  readonly latest?: string;
  readonly checkedAt?: number;
  readonly failedAt?: number;
}

export interface ResolveLatestVersionOptions {
  readonly cacheFile?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: number;
  readonly allowNetwork?: boolean;
}

export function parseSemver(version: string): ParsedSemver | undefined {
  const match = SEMVER_RE.exec(version.trim());
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined;
  const prerelease = match[4];
  const bare = `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ""}`;
  return { major, minor, patch, ...(prerelease ? { prerelease } : {}), raw: bare };
}

function comparePrerelease(a: string | undefined, b: string | undefined): -1 | 0 | 1 {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  const pa = a.split(".");
  const pb = b.split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const ia = pa[i];
    const ib = pb[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia) ? Number(ia) : undefined;
    const nb = /^\d+$/.test(ib) ? Number(ib) : undefined;
    if (na !== undefined && nb !== undefined) return na < nb ? -1 : 1;
    if (na !== undefined) return -1;
    if (nb !== undefined) return 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

export function isMovingLatestTarballUrl(specifier: string | undefined): boolean {
  return typeof specifier === "string" && MOVING_LATEST_URL_RE.test(specifier.trim());
}

export function classifyVersionDrift(
  current: string,
  latest: string,
  options: VersionDriftOptions = {},
): VersionDriftKind {
  const cur = parseSemver(current);
  const lat = parseSemver(latest);
  if (!cur || !lat) return "ok";
  if (options.movingLatestUrl) return "moving-latest-url";
  if (compareSemver(cur, lat) >= 0) return "ok";
  const isMajorBehind = options.zeroVerMajor
    ? (cur.major === 0 ? lat.major > 0 || lat.minor > cur.minor : lat.major > cur.major)
    : lat.major > cur.major;
  if (isMajorBehind) {
    if (options.allowMajor !== undefined && cur.major === options.allowMajor) return "ok";
    return "major";
  }
  return "minor-or-patch";
}

function readJsonRecord(filePath: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function readWorkspaceCatalogVibestack(root: string, catalogName?: string): string | undefined {
  const wsFile = path.join(root, "pnpm-workspace.yaml");
  if (!fs.existsSync(wsFile)) return undefined;
  try {
    const lines = fs.readFileSync(wsFile, "utf8").split(/\r?\n/);
    let section: "default" | "named" | undefined;
    let namedCatalog: string | undefined;
    let namedIndent = 0;
    for (const raw of lines) {
      const line = raw.replace(/\s+#.*$/, "");
      if (/^[^\s#]/.test(line)) {
        section = /^catalog:\s*$/.test(line) ? "default" : /^catalogs:\s*$/.test(line) ? "named" : undefined;
        namedCatalog = undefined;
        continue;
      }
      if (section === "named") {
        const head = /^(\s+)["']?([\w.-]+)["']?:\s*$/.exec(line);
        if (head && (namedCatalog === undefined || head[1]!.length <= namedIndent)) {
          namedCatalog = head[2];
          namedIndent = head[1]!.length;
          continue;
        }
        if (namedCatalog !== catalogName) continue;
      } else if (section !== "default" || catalogName !== undefined) {
        continue;
      }
      const match = /^\s+["']?vibestack["']?:\s*["']?([^"'\s]+)["']?\s*$/.exec(line);
      if (match?.[1]) return match[1];
    }
  } catch {
    /* ignore unreadable workspace file */
  }
  return undefined;
}

function readPackageVibestackSpecifier(root: string, pkg: Record<string, unknown> | undefined): string | undefined {
  if (!pkg) return undefined;
  for (const field of ["devDependencies", "dependencies"] as const) {
    const group = pkg[field];
    if (group && typeof group === "object" && !Array.isArray(group)) {
      const value = (group as Record<string, unknown>).vibestack;
      if (typeof value === "string" && value.trim()) {
        const trimmed = value.trim();
        if (trimmed === "catalog:") return readWorkspaceCatalogVibestack(root) ?? trimmed;
        const namedCatalog = /^catalog:([\w.-]+)$/.exec(trimmed)?.[1];
        if (namedCatalog) return readWorkspaceCatalogVibestack(root, namedCatalog) ?? trimmed;
        return trimmed;
      }
    }
  }
  return undefined;
}

function resolveInstalledVibestackVersion(root: string): string | undefined {
  const pkgJsonPath = path.join(root, "package.json");
  const candidates: string[] = [];
  if (fs.existsSync(pkgJsonPath)) {
    try {
      candidates.push(createRequire(pkgJsonPath).resolve("vibestack/package.json"));
    } catch {
      /* fallback below */
    }
  }
  candidates.push(path.join(root, "node_modules", "vibestack", "package.json"));
  for (const candidate of candidates) {
    const installed = readJsonRecord(candidate);
    if (installed?.name === "vibestack" && typeof installed.version === "string" && parseSemver(installed.version)) {
      return parseSemver(installed.version)!.raw;
    }
  }
  return undefined;
}

function readManifestVersion(root: string): string | undefined {
  const manifest = readJsonRecord(path.join(root, ".agents", ".vibestack-manifest.json"));
  if (typeof manifest?.version === "string") {
    return parseSemver(manifest.version)?.raw;
  }
  return undefined;
}

export function detectProjectVibestack(root: string): ProjectVibestackInfo {
  const resolvedRoot = path.resolve(root);
  const authoringPkg = readJsonRecord(path.join(resolvedRoot, "packages", "vibestack", "package.json"));
  if (authoringPkg?.name === "vibestack") {
    return { mode: "authoring", isLocalLink: true, movingLatestUrl: false };
  }

  const rootPkg = readJsonRecord(path.join(resolvedRoot, "package.json"));
  const specifier = readPackageVibestackSpecifier(resolvedRoot, rootPkg);
  const isLocalLink = typeof specifier === "string" && /^(?:file:|link:|workspace:)/i.test(specifier);
  const movingLatestUrl = isMovingLatestTarballUrl(specifier);

  const installedVersion = resolveInstalledVibestackVersion(resolvedRoot);
  if (installedVersion) {
    return { mode: "installed", version: installedVersion, ...(specifier ? { specifier } : {}), isLocalLink, movingLatestUrl };
  }

  if (fs.existsSync(path.join(resolvedRoot, "vibestack", "spec.ts"))) {
    const config = readJsonRecord(path.join(resolvedRoot, "vibestack.json"));
    const versionFile = path.join(resolvedRoot, "vibestack", "VERSION");
    const fileVersion = fs.existsSync(versionFile) ? parseSemver(fs.readFileSync(versionFile, "utf8"))?.raw : undefined;
    const configVersion = typeof config?.vibestackVersion === "string" ? parseSemver(config.vibestackVersion)?.raw : undefined;
    const rootVersion = rootPkg?.name === "vibestack" && typeof rootPkg.version === "string"
      ? parseSemver(rootPkg.version)?.raw
      : undefined;
    const version = readManifestVersion(resolvedRoot) ?? configVersion ?? fileVersion ?? rootVersion;
    return { mode: "vendored", ...(version ? { version } : {}), ...(specifier ? { specifier } : {}), isLocalLink: false, movingLatestUrl: false };
  }

  const manifestVersion = readManifestVersion(resolvedRoot);
  if (manifestVersion) {
    return { mode: "installed", version: manifestVersion, ...(specifier ? { specifier } : {}), isLocalLink, movingLatestUrl };
  }

  return { mode: "none", ...(specifier ? { specifier } : {}), isLocalLink, movingLatestUrl };
}

export function defaultVersionCachePath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const base = env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(base, "vibestack", "latest-release.json");
}

export function readVersionCache(cacheFile = defaultVersionCachePath()): VersionCacheEntry | undefined {
  const parsed = readJsonRecord(cacheFile);
  if (!parsed) return undefined;
  const latest = typeof parsed.latest === "string" ? parseSemver(parsed.latest)?.raw : undefined;
  const checkedAt = typeof parsed.checkedAt === "number" && Number.isFinite(parsed.checkedAt) ? parsed.checkedAt : undefined;
  const failedAt = typeof parsed.failedAt === "number" && Number.isFinite(parsed.failedAt) ? parsed.failedAt : undefined;
  if (!latest && checkedAt === undefined && failedAt === undefined) return undefined;
  return {
    ...(latest ? { latest } : {}),
    ...(checkedAt !== undefined ? { checkedAt } : {}),
    ...(failedAt !== undefined ? { failedAt } : {}),
  };
}

export function writeVersionCache(cacheFile: string, entry: VersionCacheEntry): void {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const temp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
    fs.renameSync(temp, cacheFile);
  } catch {
    /* fail open when cache directory is read-only or unavailable */
  }
}

function parseTagFromUrl(url: string): string | undefined {
  const tag = RELEASE_TAG_PATH_RE.exec(url)?.[1];
  return tag ? parseSemver(tag)?.raw : undefined;
}

export async function fetchLatestReleaseVersion(timeoutMs = ASYNC_FETCH_TIMEOUT_MS): Promise<string> {
  const response = await fetch(LATEST_RELEASE_URL, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const location = response.headers.get("location");
  if (location) {
    const fromHeader = parseTagFromUrl(location);
    if (fromHeader) return fromHeader;
  }
  const followed = await fetch(LATEST_RELEASE_URL, {
    method: "HEAD",
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const fromUrl = parseTagFromUrl(followed.url);
  if (fromUrl) return fromUrl;
  throw new Error(`${LATEST_RELEASE_URL} led to ${followed.url || `status ${followed.status}`}, not a release tag`);
}

export async function refreshVersionCache(
  cacheFile = defaultVersionCachePath(),
  timeoutMs = ASYNC_FETCH_TIMEOUT_MS,
): Promise<string | undefined> {
  const existing = readVersionCache(cacheFile);
  try {
    const latest = await fetchLatestReleaseVersion(timeoutMs);
    writeVersionCache(cacheFile, { latest, checkedAt: Date.now() });
    return latest;
  } catch {
    writeVersionCache(cacheFile, {
      ...(existing?.latest ? { latest: existing.latest } : {}),
      ...(existing?.checkedAt !== undefined ? { checkedAt: existing.checkedAt } : {}),
      failedAt: Date.now(),
    });
    return existing?.latest;
  }
}

export function shouldSkipVersionCheck(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  if (env.VIBESTACK_SKIP_VERSION_CHECK === "1" || env.VIBESTACK_OFFLINE === "1") return true;
  if (env.VIBESTACK_LATEST_VERSION) return false;
  const inCi = env.CI === "true" || env.CI === "1" || env.GITHUB_ACTIONS === "true";
  if (inCi && env.VIBESTACK_CHECK_VERSION !== "1") return true;
  return false;
}

const REFRESH_PROBE_SCRIPT = `
import fs from "node:fs";
import path from "node:path";
const cacheFile = process.argv[1];
const timeoutMs = Number(process.argv[2] || "1200");
const url = ${JSON.stringify(LATEST_RELEASE_URL)};
const tagRe = /\\/releases\\/tag\\/v?(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)(?:$|[?#])/;
const write = (entry) => {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const tmp = cacheFile + "." + process.pid + "." + Date.now() + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(entry, null, 2) + "\\n", "utf8");
    fs.renameSync(tmp, cacheFile);
  } catch {}
};
let prev = {};
try { prev = JSON.parse(fs.readFileSync(cacheFile, "utf8")); } catch {}
try {
  let tag;
  const res = await fetch(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  const loc = res.headers.get("location");
  if (loc) tag = tagRe.exec(loc)?.[1];
  if (!tag) {
    const f = await fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    tag = tagRe.exec(f.url)?.[1];
  }
  if (tag) write({ latest: tag, checkedAt: Date.now() });
  else write({ ...prev, failedAt: Date.now() });
} catch {
  write({ ...prev, failedAt: Date.now() });
}
`;

export function resolveLatestVersionSync(options: ResolveLatestVersionOptions = {}): string | undefined {
  const env = options.env ?? process.env;
  if (shouldSkipVersionCheck(env)) return undefined;
  const override = env.VIBESTACK_LATEST_VERSION;
  if (override) return parseSemver(override)?.raw;

  const cacheFile = options.cacheFile ?? defaultVersionCachePath(env);
  const now = options.now ?? Date.now();
  const cached = readVersionCache(cacheFile);

  if (cached?.latest && cached.checkedAt !== undefined && now - cached.checkedAt < POSITIVE_TTL_MS) {
    return cached.latest;
  }
  if (cached?.failedAt !== undefined && now - cached.failedAt < NEGATIVE_TTL_MS) {
    return cached.latest;
  }
  if (options.allowNetwork === false) {
    return cached?.latest;
  }

  if (cached?.latest) {
    try {
      const child = spawn(process.execPath, ["--input-type=module", "-e", REFRESH_PROBE_SCRIPT, cacheFile, "5000"], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    } catch {
      /* fail open */
    }
    return cached.latest;
  }

  try {
    execFileSync(process.execPath, ["--input-type=module", "-e", REFRESH_PROBE_SCRIPT, cacheFile, String(COLD_PROBE_TIMEOUT_MS - 200)], {
      timeout: COLD_PROBE_TIMEOUT_MS,
      stdio: "ignore",
    });
  } catch {
    writeVersionCache(cacheFile, { failedAt: now });
    return undefined;
  }
  return readVersionCache(cacheFile)?.latest;
}

export function formatVersionDiagnostic(
  drift: Exclude<VersionDriftKind, "ok">,
  info: ProjectVibestackInfo,
  latest: string,
): string {
  const current = info.version ?? "unknown";
  if (drift === "moving-latest-url") {
    return `Vibestack ${current} is pinned via the moving \`releases/latest/download/vibestack.tgz\` URL (latest is ${latest}), which pnpm freezes in pnpm-lock.yaml. Run \`pnpm exec vibestack upgrade\` to pin v${latest} and update.`;
  }
  if (drift === "minor-or-patch") {
    if (info.mode === "vendored") {
      return `Vendored Vibestack ${current} is behind the latest release ${latest} (minor/point update required). Sync vibestack/ to v${latest} or switch to the installed \`vibestack\` package so \`pnpm exec vibestack upgrade\` updates in one command.`;
    }
    return `Vibestack ${current} is behind the latest release ${latest} (minor/point update required). Run \`pnpm exec vibestack upgrade\` to update, then re-run \`pnpm check\` and \`pnpm lint\`.`;
  }
  const curMajor = parseSemver(current)?.major ?? 0;
  return `Vibestack ${current} is behind major release ${latest}. Review breaking changes at ${GITHUB_RELEASES_BASE}/tag/v${latest} and run \`pnpm exec vibestack upgrade ${latest}\` when ready (or pass \`versionCheck: { allowMajor: ${curMajor} }\` in eslint.config.js to stay on v${curMajor}.x).`;
}
