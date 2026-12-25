import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isRecord } from "./config.ts";
import { onPath, tryLock, writeWhole } from "./run.ts";
import { pool } from "./util.ts";
import { notesLineAbove } from "./prototype-notes.ts";
import { AGENT_HOSTS, IN_REPO_WORKTREES, noteCommand, REGISTRY, unlinkWorktreeHook, vibestackCommand, WORKTREE_DIR, type AgentHost } from "./skill-links.ts";

/** Who can make a worktree: `gemini` stands for Antigravity and Gemini CLI, `cursor` for Cursor and Grok Build's Agents Window, `droid` for Factory. */
const AGENTS = ["claude", "codex", "gemini", "grok", "cursor", "droid", "muse", "human", "unknown"] as const;
type Agent = (typeof AGENTS)[number];
const isAgent = (value: unknown): value is Agent => AGENTS.some((agent) => agent === value);

/** What the registry keeps of a worktree: only what git cannot say. */
interface Entry {
  branch?: string;
  base?: string;
  createdAt: string;
  purpose?: string;
  createdBy: { agent: Agent; session?: string };
}

interface Registry {
  version: 1;
  worktrees: Record<string, Entry>;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const IDLE_DAYS = 14;

/** Branches that live on after a merge: never counted as integrated, never deleted. */
const LONG_LIVED = /^(main|master|develop|development|trunk|stable|releases?\/.+)$/;

/** Reflog subjects of a commit made in a worktree, as opposed to a checkout, reset, pull or merge of the base. */
const MADE_HERE = /^(commit|cherry-pick|revert|am)\b/;

/** Reflog subjects that can carry a commit a nested repository made: a worktree's, and a merge or rebase, by hand or by pull; never a clone, fetch, checkout or reset. A commit one names is never taken as received. */
const MADE_IN_NESTED = new RegExp(`${MADE_HERE.source}|^(merge|rebase|pull)\\b`);

/** Reflog subjects that move a ref to a commit received from elsewhere: a clone, a first pull, a fast-forward to a commit named by hash or pulled, and the upstream a pull rebases onto. */
const RECEIVED = /^(clone: |initial pull$|merge [0-9a-f]{7,64}: Fast-forward$|pull\b.*(: Fast-forward| \(start\): checkout [0-9a-f]{7,64})$)/;

type Integration = "ancestor" | "cherry" | "tree" | "pr";

/** What `clean --apply` does with each class: remove it, remove it only with `--idle`, relink it, or keep it. */
const CLASSES = {
  main: { does: "keep", why: "the main worktree" },
  current: { does: "keep", why: "this shell is in it" },
  moved: { does: "repair", why: "moved with its repository; `git worktree repair` relinks it" },
  locked: { does: "keep", why: "locked" },
  holds: { does: "keep", why: "another worktree is inside it, and removing it would delete that one's files" },
  nested: { does: "keep", why: "a git repository among its ignored files has changes, a stash or commits made in it that no remote has" },
  offline: { does: "keep", why: "on a disk that is not there now" },
  prunable: { does: "remove", why: "its directory is gone" },
  stranded: { does: "keep", why: "its directory is gone, but its HEAD holds commits no branch, tag or remote has" },
  dirty: { does: "keep", why: "uncommitted or untracked changes" },
  recent: { does: "keep", why: "used in the last hour" },
  integrated: { does: "remove", why: "the commits made in it are in the base" },
  gone: { does: "keep", why: "upstream deleted but commits not found in the base: review" },
  idle: { does: "idle", why: "clean, pushed and untouched" },
  active: { does: "keep", why: "in progress" },
} as const;
type Class = keyof typeof CLASSES;

/** The classes that integration may change, or that delete a merged branch with their worktree. */
const UNPROTECTED: readonly Class[] = ["prunable", "gone", "idle", "active"];
type Fate = "remove" | "repair" | "keep";

/** What git says of one worktree. */
interface Facts {
  path: string;
  head?: string;
  branch?: string;
  main: boolean;
  current: boolean;
  locked?: string;
  holds?: string;
  nested?: string;
  relink?: string;
  missing: boolean;
  offline: boolean;
  dirty: boolean;
  unpushed: number;
  stranded: number;
  integrated?: Integration;
  gone: boolean;
  longLived: boolean;
  createdAt: number;
  lastUsed: number;
}

interface Worktree extends Facts {
  class: Class;
  detail?: string;
  entry?: Entry;
  bytes?: number;
}

interface Repo {
  main: string;
  base?: string;
  worktrees: Worktree[];
  orphans: Orphan[];
}

/** A checkout an agent left of a repository that is gone; `nested` names a repository inside it holding work found nowhere else, which keeps it. */
interface Orphan { path: string; nested?: string; bytes?: number }

/** One class per worktree, protections first. */
function classify(w: Facts, now: number, idleDays: number): { class: Class; detail?: string } {
  if (w.main) return { class: "main" };
  if (w.current) return { class: "current" };
  if (w.relink) return { class: "moved", detail: w.relink === w.path ? undefined : `now at ${tilde(w.relink)}` };
  if (w.locked !== undefined) return { class: "locked", detail: w.locked || undefined };
  if (w.holds) return { class: "holds", detail: tilde(w.holds) };
  if (w.nested) return { class: "nested", detail: tilde(w.nested) };
  if (w.missing && w.offline) return { class: "offline" };
  if (w.missing && w.stranded) return { class: "stranded", detail: `\`git branch <name> ${w.head}\` keeps its ${w.stranded} commit${w.stranded === 1 ? "" : "s"}` };
  if (w.missing) return { class: "prunable" };
  if (w.dirty) return { class: "dirty" };
  if (now - w.lastUsed < HOUR) return { class: "recent" };
  if (w.integrated) return { class: "integrated", detail: w.integrated };
  if (w.gone) return { class: "gone" };
  if (w.longLived) return { class: "active", detail: "long-lived branch" };
  if (!w.unpushed && now - w.lastUsed >= idleDays * DAY) return { class: "idle" };
  return { class: "active" };
}

const fate = (w: Worktree, idle: boolean): Fate => {
  const does = CLASSES[w.class].does;
  return does === "idle" ? (idle ? "remove" : "keep") : does;
};

const run = promisify(execFile);

async function git(cwd: string, args: string[], input?: string): Promise<{ ok: boolean; out: string }> {
  try {
    if (input !== undefined) {
      const { exec } = await import("./run.ts");
      const res = await exec("git", args, cwd, { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }, input);
      return res.status === 0 && !res.stopped ? { ok: true, out: res.stdout } : { ok: false, out: res.stderr || res.stdout || res.stopped || "git failed" };
    }
    const { stdout } = await run("git", args, { cwd, maxBuffer: 1 << 26, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } });
    return { ok: true, out: stdout };
  } catch (e) {
    const failed = e as { stdout?: string; stderr?: string; message: string };
    return { ok: false, out: failed.stderr || failed.stdout || failed.message };
  }
}

const DU_CONCURRENCY = 4;
const GIT_INVENTORY_CONCURRENCY = Math.min(8, os.availableParallelism());

function vibestackCacheRoot(): string {
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "vibestack");
}

/** Bytes a directory takes on disk, as `du` counts them; clones and hard links count in full. */
async function size(dir: string): Promise<number> {
  if (!fs.existsSync(dir)) return 0;
  try {
    const { stdout } = await run("du", ["-sk", "--", dir], { maxBuffer: 1 << 20 });
    return Number(stdout.split(/\s/)[0]) * 1024 || 0;
  } catch (e) {
    return Number((e as { stdout?: string }).stdout?.split(/\s/)[0]) * 1024 || 0;
  }
}

const free = (dir: string) => {
  const s = fs.statfsSync(dir);
  return s.bavail * s.bsize;
};

const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

const MOUNT_ROOTS = ["/", "/Volumes", "/mnt", "/media", "/run/media"];

/**
 * A path that is missing for certain: its nearest existing ancestor is a readable, non-empty directory that is not a
 * mount root, so neither an unplugged disk, an unmounted share nor a directory this user cannot enter hides it.
 */
function confirmedMissing(target: string): boolean {
  for (let dir = target; ; dir = path.dirname(dir)) {
    try {
      fs.statSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT" && path.dirname(dir) !== dir) continue;
      return false;
    }
    if (dir === target || MOUNT_ROOTS.includes(dir)) return false;
    try { return fs.readdirSync(dir).length > 0; } catch { return false; }
  }
}

/** Where a `.git` file points, resolved as git resolves it. */
function gitdirOf(dir: string): string | undefined {
  try {
    const line = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(dir, ".git"), "utf8"))?.[1]?.trim();
    return line ? path.resolve(dir, line) : undefined;
  } catch {
    return undefined;
  }
}

interface Listed { path: string; head?: string; branch?: string; locked?: string; prunable: boolean; bare: boolean }

function parseList(out: string): Listed[] {
  const records: Listed[] = [];
  let current: Listed | undefined;
  for (const line of out.split("\0")) {
    if (!line) { current = undefined; continue; }
    const [key, ...rest] = line.split(" ");
    const value = rest.join(" ");
    if (key === "worktree") records.push(current = { path: value, prunable: false, bare: false });
    else if (!current) continue;
    else if (key === "HEAD") current.head = value;
    else if (key === "branch") current.branch = value.replace(/^refs\/heads\//, "");
    else if (key === "locked") current.locked = value;
    else if (key === "prunable") current.prunable = true;
    else if (key === "bare") current.bare = true;
  }
  return records;
}

async function list(cwd: string): Promise<Listed[]> {
  const listed = parseList((await git(cwd, ["worktree", "list", "--porcelain", "-z"])).out);
  if (!listed.length) throw new Error(`git lists no worktrees for ${cwd}`);
  return listed;
}

/** Each linked worktree's administrative directory, by the worktree's path. */
function adminDirs(common: string): Map<string, string> {
  const root = path.join(common, "worktrees");
  const found = new Map<string, string>();
  for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const admin = path.join(root, name);
    try { found.set(real(path.dirname(path.resolve(admin, fs.readFileSync(path.join(admin, "gitdir"), "utf8").trim()))), admin); } catch { /* not a worktree's directory */ }
  }
  return found;
}

const times = (admin: string | undefined) => {
  const stat = admin && fs.statSync(admin, { throwIfNoEntry: false });
  if (!admin || !stat) return { createdAt: 0, lastUsed: Date.now() };
  const used = ["HEAD", "index", "logs/HEAD"].map((f) => fs.statSync(path.join(admin, f), { throwIfNoEntry: false })?.mtimeMs ?? 0);
  return { createdAt: stat.birthtimeMs || stat.ctimeMs, lastUsed: Math.max(...used) };
};

async function baseRef(main: string): Promise<string | undefined> {
  const origin = await git(main, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
  if (origin.ok && origin.out.trim()) return origin.out.trim();
  for (const ref of ["origin/main", "origin/master", "origin/develop", "main", "master", "develop"]) {
    if ((await git(main, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])).ok) return ref;
  }
  return undefined;
}

/** The head commits of pull requests GitHub merged into the base branch, when `gh` can say; nothing offline. */
async function mergedHeads(main: string, baseBranch: string): Promise<Set<string>> {
  const url = await git(main, ["remote", "get-url", "origin"]);
  const gh = onPath("gh");
  if (!gh || !url.ok || !url.out.includes("github.com")) return new Set();
  try {
    const { stdout } = await run(gh, ["pr", "list", "--state", "merged", "--base", baseBranch, "--limit", "500", "--json", "headRefOid", "--jq", ".[].headRefOid"], { cwd: main, timeout: 60_000, maxBuffer: 1 << 24 });
    return new Set(stdout.split("\n").filter(Boolean));
  } catch {
    return new Set();
  }
}

/** Whether a commit was ever made in this worktree or on its branch, so a fresh checkout of the base never counts as merged work. */
async function worked(main: string, worktree: string, branch: string | undefined): Promise<boolean> {
  const logs = await Promise.all([
    ...(fs.existsSync(worktree) ? [git(worktree, ["log", "-g", "--format=%gs", "HEAD", "--"])] : []),
    ...(branch ? [git(main, ["log", "-g", "--format=%gs", `refs/heads/${branch}`, "--"])] : []),
  ]);
  return logs.some(({ ok, out }) => ok && out.split("\n").some((line) => MADE_HERE.test(line)));
}

async function integration(main: string, head: string, base: string, baseTree: string, getMerged: () => Promise<Set<string>>): Promise<Integration | undefined> {
  if ((await git(main, ["merge-base", "--is-ancestor", head, base])).ok) return "ancestor";
  const cherry = await git(main, ["cherry", base, head]);
  const lines = cherry.out.split("\n").filter(Boolean);
  if (cherry.ok && lines.length && lines.every((line) => line.startsWith("-"))) return "cherry";
  const merge = await git(main, ["merge-tree", "--write-tree", base, head]);
  if (merge.ok && merge.out.split("\n")[0] === baseTree) return "tree";
  if ((await getMerged()).has(head)) return "pr";
  return undefined;
}

/** The git repositories in or under `dir`, its symbolic links not followed. */
async function repositoriesUnder(dir: string): Promise<string[]> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  const below = await Promise.all(entries.filter((e) => e.isDirectory() && e.name !== ".git").map((e) => repositoriesUnder(path.join(dir, e.name))));
  return [...(entries.some((e) => e.name === ".git") ? [dir] : []), ...below.flat()];
}

/** Whether a repository holds work found nowhere else: changes, a stash, or a commit no remote holds that nothing records as received (a clone, a fast-forward or rebase onto a fetched commit, the last fetch, a shallow boundary), so a pinned checkout of someone's commit holds none and a commit whose reflog is gone still counts; one git cannot read counts. */
async function holdsWork(repo: string): Promise<boolean> {
  const [status, stashes, reflog, records] = await Promise.all([
    git(repo, ["status", "--porcelain", "--untracked-files=normal"]),
    git(repo, ["stash", "list"]),
    git(repo, ["log", "-g", "--format=%H %gs", "--all"]),
    git(repo, ["rev-parse", "--git-path", "FETCH_HEAD", "--git-path", "shallow"]),
  ]);
  if (!status.ok || !stashes.ok || !reflog.ok || !records.ok || status.out.trim() !== "" || stashes.out.trim() !== "") return true;
  const entries = reflog.out.split("\n").filter(Boolean).map((line) => ({ commit: line.slice(0, line.indexOf(" ")), subject: line.slice(line.indexOf(" ") + 1) }));
  const made = new Set(entries.filter(({ subject }) => MADE_IN_NESTED.test(subject) && !RECEIVED.test(subject)).map(({ commit }) => commit));
  const recorded = await Promise.all(records.out.split("\n").filter(Boolean).map((file) => fs.promises.readFile(path.resolve(repo, file), "utf8").catch(() => "")));
  const received = new Set([...entries.filter(({ subject }) => RECEIVED.test(subject)).map(({ commit }) => commit), ...recorded.flatMap((text) => text.match(/^[0-9a-f]{40,64}\b/gm) ?? [])].filter((commit) => !made.has(commit)));
  const receivedList = [...received];
  const unaccounted = receivedList.length > 500
    ? await git(repo, ["rev-list", "--max-count=1", "--ignore-missing", "--all", "--stdin"], ["--not", "--remotes", ...receivedList].join("\n") + "\n")
    : await git(repo, ["rev-list", "--max-count=1", "--ignore-missing", "--all", "--not", "--remotes", ...receivedList]);
  return !unaccounted.ok || unaccounted.out.trim() !== "";
}

/** The first git repository among a worktree's ignored files that holds work found nowhere else, which removing the worktree would delete. */
async function nestedWork(worktree: string): Promise<string | undefined> {
  const ignored = await git(worktree, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  const dirs = ignored.ok ? ignored.out.split("\0").filter((entry) => entry.endsWith("/")).map((entry) => path.join(worktree, entry)) : [];
  const repos = (await Promise.all(dirs.map(repositoriesUnder))).flat();
  return (await pool(repos, async (repo) => await holdsWork(repo) ? repo : undefined, GIT_INVENTORY_CONCURRENCY)).find(Boolean);
}

/** The first repository in an orphan holding work found nowhere else; a checkout of a repository that is gone, as the orphan's own are, holds none. */
async function orphanWork(orphan: string): Promise<string | undefined> {
  const repos = (await repositoriesUnder(orphan)).filter((repo) => {
    const gitdir = gitdirOf(repo);
    return !gitdir || !confirmedMissing(repositoryOf(gitdir));
  });
  return (await pool(repos, async (repo) => await holdsWork(repo) ? repo : undefined, GIT_INVENTORY_CONCURRENCY)).find(Boolean);
}

/** A repository as seen from inside it. */
interface Place { main: string; common: string; current?: string }

async function repository(cwd: string): Promise<Place> {
  const both = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"]);
  let commonOut: string;
  let current: string | undefined;
  if (both.ok) {
    const lines = both.out.trim().split("\n");
    commonOut = lines[0]?.trim() ?? "";
    current = lines[1]?.trim() ? real(lines[1].trim()) : undefined;
  } else {
    const common = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (!common.ok) throw new Error(`${cwd} is not inside a git repository`);
    commonOut = common.out.trim();
  }
  return { main: (await list(cwd))[0].path, common: commonOut, current };
}

/** A checkout under a directory where agents keep worktrees; `gitdir` is absent for a full clone or non-git entry. */
interface Link { top: string; dir: string; gitdir?: string; topHasOther?: boolean }

/** Where agents keep worktrees: this machine's agent homes, and this repository's own places. */
const agentRoots = (main: string) => [
  path.join(os.homedir(), ".codex", "worktrees"),
  path.join(os.homedir(), ".gemini", "antigravity", "worktrees"),
  path.join(os.homedir(), ".grok", "worktrees"),
  path.join(os.homedir(), ".cursor", "worktrees"),
  ...Object.values(IN_REPO_WORKTREES).map((dir) => path.join(main, dir)),
  path.join(main, WORKTREE_DIR),
];

const within = (parent: string, dir: string) => {
  const relative = path.relative(parent, dir);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

/** The repository a `.git` file names: a linked worktree's administrative directory sits in its `worktrees/`. */
const repositoryOf = (gitdir: string) => path.basename(path.dirname(gitdir)) === "worktrees" ? path.dirname(path.dirname(gitdir)) : gitdir;

/** Every checkout one level or two under the agent roots; symlinks and directories holding non-git siblings are never wiped as a whole. */
function agentLinks(main: string): Link[] {
  const links: Link[] = [];
  for (const root of agentRoots(main)) {
    let names: string[];
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const name of names) {
      const top = path.join(root, name);
      const topStat = fs.lstatSync(top, { throwIfNoEntry: false });
      if (!topStat || !topStat.isDirectory() || topStat.isSymbolicLink()) continue;
      try {
        const topDotGit = fs.lstatSync(path.join(top, ".git"), { throwIfNoEntry: false });
        if (topDotGit?.isDirectory()) {
          links.push({ top, dir: top });
          continue;
        }
        if (topDotGit?.isFile()) {
          links.push({ top, dir: top, gitdir: gitdirOf(top) });
          continue;
        }
        const entries = fs.readdirSync(top, { withFileTypes: true });
        let topHasOther = false;
        const childLinks: Link[] = [];
        for (const entry of entries) {
          if (entry.name === ".DS_Store") continue;
          if (!entry.isDirectory() || entry.isSymbolicLink()) {
            topHasOther = true;
            continue;
          }
          const dir = path.join(top, entry.name);
          const dotgit = fs.lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false });
          if (dotgit?.isDirectory()) childLinks.push({ top, dir });
          else if (dotgit?.isFile()) childLinks.push({ top, dir, gitdir: gitdirOf(dir) });
          else topHasOther = true;
        }
        for (const link of childLinks) {
          links.push(topHasOther ? { ...link, topHasOther: true } : link);
        }
      } catch {
        links.push({ top, dir: top });
      }
    }
  }
  return links;
}

/**
 * Where a worktree git lists at a missing path went when its repository moved with it: a checkout under an agent root
 * whose `.git` names this worktree's administrative directory under the old repository, at the same place relative to it.
 */
function movedTo(listedPath: string, admin: string | undefined, main: string, links: Link[]): string | undefined {
  if (!admin) return undefined;
  const id = path.basename(admin);
  return links.find(({ dir, gitdir }) => {
    if (!gitdir || path.basename(gitdir) !== id || path.basename(path.dirname(gitdir)) !== "worktrees" || fs.existsSync(gitdir)) return false;
    const oldMain = path.dirname(path.dirname(path.dirname(gitdir)));
    return path.relative(oldMain, listedPath) === path.relative(main, dir);
  })?.dir;
}

/** Every worktree of the repository holding `cwd`, with what git says of it and its class; the registry is reconciled with git on the way. */
async function inventory(cwd: string, options: { network: boolean; idleDays: number; sized: (w: Worktree) => boolean; orphans?: boolean }): Promise<Repo> {
  const place = await repository(cwd);
  const { main, current } = place;
  const { registry, listed, admins } = await reconcile(place);
  const base = await baseRef(main);
  const baseBranch = base?.replace(/^[^/]+\//, "");
  const [gone, baseTree] = await Promise.all([
    git(main, ["for-each-ref", "--format=%(refname:short)%00%(upstream:track)", "refs/heads"]).then(({ out }) =>
      new Set(out.split("\n").map((line) => line.split("\0")).filter(([, track]) => track === "[gone]").map(([name]) => name))),
    base ? git(main, ["rev-parse", `${base}^{tree}`]).then(({ out }) => out.trim()) : Promise.resolve(""),
  ]);
  let mergedPromise: Promise<Set<string>> | undefined;
  const getMerged = () => {
    if (!options.network || !baseBranch) return Promise.resolve(new Set<string>());
    return mergedPromise ??= mergedHeads(main, baseBranch);
  };
  const now = Date.now();
  const realPaths = listed.map((w) => real(w.path));
  const missingFlags = listed.map((w) => w.path !== main && (w.prunable || !fs.existsSync(w.path)));
  const links = options.orphans || missingFlags.some(Boolean) ? agentLinks(main) : [];
  const present = listed.flatMap((_, idx) => missingFlags[idx] || !fs.existsSync(listed[idx].path) ? [] : [realPaths[idx]]);
  const unsizedWorktrees = await pool(listed.map((w, idx) => ({ w, realPath: realPaths[idx], missing: missingFlags[idx] })), async ({ w, realPath, missing }): Promise<Worktree> => {
    const isMain = w.path === main;
    const admin = admins.get(realPath);
    const gitdir = isMain || missing ? undefined : gitdirOf(w.path);
    const relink = isMain ? undefined : missing ? movedTo(w.path, admin, main, links) : gitdir && !fs.existsSync(gitdir) ? w.path : undefined;
    const head = w.head && !/^0+$/.test(w.head) ? w.head : undefined;
    const [status, unpushed, stranded] = await Promise.all([
      missing || isMain || relink ? Promise.resolve("") : git(w.path, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]).then(({ ok, out }) => ok ? out : "unreadable"),
      head && !missing ? git(main, ["rev-list", "--count", head, "--not", "--remotes"]).then(({ ok, out }) => ok ? Number(out.trim()) : 1) : Promise.resolve(0),
      head && missing ? git(main, ["rev-list", "--count", head, "--not", "--branches", "--tags", "--remotes"]).then(({ ok, out }) => ok ? Number(out.trim()) : 1) : Promise.resolve(0),
    ]);
    const facts: Facts = {
      path: w.path, head, branch: w.branch, main: isMain, current: !isMain && realPath === current, locked: w.locked, relink,
      holds: present.find((inside) => within(realPath, inside)),
      missing, offline: missing && !confirmedMissing(w.path), dirty: status.trim() !== "", unpushed, stranded, gone: Boolean(w.branch && gone.has(w.branch)), longLived: Boolean(w.branch && (LONG_LIVED.test(w.branch) || w.branch === baseBranch)),
      ...times(admin),
    };
    const entry = registry.worktrees[w.path];
    if (entry) facts.createdAt = Date.parse(entry.createdAt) || facts.createdAt;
    let verdict = classify(facts, now, options.idleDays);
    if (head && base && UNPROTECTED.includes(verdict.class) && !facts.longLived && await worked(main, w.path, w.branch)) {
      facts.integrated = await integration(main, head, base, baseTree, getMerged);
      verdict = classify(facts, now, options.idleDays);
    }
    if (!missing && (CLASSES[verdict.class].does === "remove" || verdict.class === "idle")) {
      facts.nested = await nestedWork(w.path);
      verdict = classify(facts, now, options.idleDays);
    }
    return { ...facts, ...verdict, entry };
  }, GIT_INVENTORY_CONCURRENCY);
  const worktrees = await pool(unsizedWorktrees, async (worktree): Promise<Worktree> =>
    options.sized(worktree) && !worktree.missing ? { ...worktree, bytes: await size(worktree.path) } : worktree, DU_CONCURRENCY);
  let orphans: Orphan[] = [];
  if (options.orphans && links.length) {
    const claimed = new Set([...realPaths, ...worktrees.flatMap((w) => w.relink ? [real(w.relink)] : [])]);
    const isOrphanLink = ({ dir, gitdir }: Link) => gitdir !== undefined && confirmedMissing(repositoryOf(gitdir)) && !claimed.has(real(dir));
    const tops = [...new Set(links.map((link) => link.top))].filter((top) => !within(main, top));
    const gone: string[] = [];
    for (const top of tops) {
      const ofTop = links.filter((link) => link.top === top);
      if (!ofTop.some((link) => link.topHasOther) && ofTop.every(isOrphanLink)) {
        gone.push(top);
      } else {
        for (const link of ofTop) {
          if (link.dir !== top && isOrphanLink(link)) gone.push(link.dir);
        }
      }
    }
    orphans = await pool(gone, async (target) => ({ path: target, nested: await orphanWork(target) }), GIT_INVENTORY_CONCURRENCY);
  }
  return { main, base, worktrees, orphans };
}

function agentOfPath(worktree: string): Agent {
  const home = os.homedir();
  for (const [dir, agent] of [[".codex", "codex"], [".gemini", "gemini"], [".grok", "grok"], [".cursor", "cursor"]] as const) {
    if (worktree.startsWith(path.join(home, dir) + path.sep)) return agent;
  }
  for (const [agent, dir] of Object.entries(IN_REPO_WORKTREES)) {
    if (worktree.includes(`${path.sep}${path.join(dir)}${path.sep}`) && isAgent(agent)) return agent;
  }
  return "unknown";
}

const madeIn = (agent: Agent, session: string | undefined): Entry["createdBy"] => ({ agent, ...(session ? { session } : {}) });

/** The agent running this command, as its environment says; Grok first, since it also runs Claude Code's and Cursor's hooks. */
function agentOfEnvironment(env = process.env): Entry["createdBy"] | undefined {
  const named = (env.AI_AGENT ?? "").toLowerCase();
  if (env.GROK_SESSION_ID || named.includes("grok")) return madeIn("grok", env.GROK_SESSION_ID);
  if (env.CLAUDECODE || named.includes("claude")) return madeIn("claude", env.CLAUDE_CODE_SESSION_ID);
  if (env.CURSOR_PROJECT_DIR || named.includes("cursor")) return madeIn("cursor", undefined);
  if (env.FACTORY_PROJECT_DIR || env.DROID_PROJECT_DIR || named.includes("droid")) return madeIn("droid", undefined);
  if (Object.keys(env).some((name) => name.startsWith("CODEX_") && name !== "CODEX_HOME") || named.includes("codex")) return madeIn("codex", env.CODEX_THREAD_ID);
  if (env.GEMINI_CLI || named.includes("gemini")) return madeIn("gemini", env.GEMINI_SESSION_ID);
  return undefined;
}

/** Who made the worktree at `where`: the environment says, else the directory it is in, else a person at a terminal. */
function madeBy(where: string, terminal: boolean): Entry["createdBy"] {
  const byPath = agentOfPath(where);
  return agentOfEnvironment() ?? { agent: byPath !== "unknown" ? byPath : terminal ? "human" : "unknown" };
}

function parseRegistry(file: string): Registry {
  if (!fs.existsSync(file)) return { version: 1, worktrees: {} };
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { throw new Error(`${file}: ${(e as Error).message}; fix or delete it, and \`${vibestackCommand("worktrees")}\` adopts every worktree again`, { cause: e }); }
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.worktrees)) throw new Error(`${file}: expected {"version":1,"worktrees":{…}}`);
  const worktrees: Record<string, Entry> = {};
  for (const [where, value] of Object.entries(raw.worktrees)) {
    if (!isRecord(value) || typeof value.createdAt !== "string" || !isRecord(value.createdBy)) throw new Error(`${file}: the entry for ${where} needs createdAt and createdBy`);
    const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    const agent = value.createdBy.agent;
    worktrees[where] = {
      ...(text(value.branch) ? { branch: text(value.branch) } : {}),
      ...(text(value.base) ? { base: text(value.base) } : {}),
      createdAt: value.createdAt,
      ...(text(value.purpose) ? { purpose: text(value.purpose) } : {}),
      createdBy: {
        agent: isAgent(agent) ? agent : "unknown",
        ...(text(value.createdBy.session) ? { session: text(value.createdBy.session) } : {}),
      },
    };
  }
  return { version: 1, worktrees };
}

/** Make git ignore the registry and `.worktrees/` in this clone when the project does not already. */
async function ensureIgnored({ main, common }: Place) {
  const missing = [];
  for (const [probe, line] of [[REGISTRY, `/${REGISTRY}*`], [`${WORKTREE_DIR}/probe`, `/${WORKTREE_DIR}/`]]) {
    if (!(await git(main, ["check-ignore", "-q", "--no-index", probe])).ok) missing.push(line);
  }
  if (!missing.length) return;
  fs.mkdirSync(path.join(common, "info"), { recursive: true });
  fs.appendFileSync(path.join(common, "info", "exclude"), `\n${missing.join("\n")}\n`);
}

/**
 * Make the registry name exactly the linked worktrees git lists, from a listing taken under the registry's lock so a
 * worktree added meanwhile is never dropped: adopt the ones it lacks, apply `change`, which is told the paths just
 * adopted, then drop the ones git no longer lists. The file is written whole, and only when it changed.
 */
async function reconcile(place: Place, change: (registry: Registry, listed: Listed[], adopted: ReadonlySet<string>) => void = () => {}, waits = 1200): Promise<{ registry: Registry; listed: Listed[]; admins: Map<string, string> }> {
  const file = path.join(place.main, REGISTRY);
  const lock = path.join(place.common, "vibestack-worktrees.lock");
  let release = tryLock(lock);
  const deadline = Date.now() + waits * 25;
  let backoff = 25;
  while (typeof release === "number" && Date.now() < deadline) {
    const jitter = Math.round(backoff * (0.75 + Math.random() * 0.5));
    await new Promise((resolve) => setTimeout(resolve, Math.min(jitter, Math.max(1, deadline - Date.now()))));
    backoff = Math.min(200, backoff * 2);
    release = tryLock(lock);
  }
  if (typeof release === "number") throw new Error(`process ${release} holds ${lock}; if it is not running, delete the lock`);
  try {
    const registry = parseRegistry(file);
    const before = JSON.stringify(registry);
    const listed = await list(place.main);
    const admins = adminDirs(place.common);
    const linked = listed.filter((w) => w.path !== place.main && !w.bare);
    const adopted = new Set(linked.map((w) => w.path).filter((where) => !registry.worktrees[where]));
    for (const w of linked) {
      registry.worktrees[w.path] ??= {
        ...(w.branch ? { branch: w.branch } : {}),
        createdAt: new Date(times(admins.get(real(w.path))).createdAt || Date.now()).toISOString(),
        createdBy: { agent: agentOfPath(w.path) },
      };
    }
    change(registry, listed, adopted);
    const known = new Set(linked.map((w) => w.path));
    for (const where of Object.keys(registry.worktrees)) if (!known.has(where)) delete registry.worktrees[where];
    const sorted: Registry = { version: 1, worktrees: Object.fromEntries(Object.entries(registry.worktrees).sort(([a], [b]) => a.localeCompare(b))) };
    if (JSON.stringify(sorted) !== before) {
      await ensureIgnored(place);
      writeWhole(file, JSON.stringify(sorted, null, 2) + "\n");
    }
    return { registry: sorted, listed, admins };
  } finally {
    release();
  }
}

/** What else fills a disk where agents work, reported with what frees it; `--machine --apply` deletes only stale Vibestack cache entries, never these. */
interface MachineItem { label: string; path: string; bytes: number; free: string }

interface CacheCleanupItem { label: string; path: string; bytes: number; reason: string }

async function staleVibestackCache(staleDays = 7): Promise<CacheCleanupItem[]> {
  const root = vibestackCacheRoot();
  if (!fs.existsSync(root)) return [];
  const cutoff = Date.now() - staleDays * DAY;
  const candidates: { label: string; path: string; reason: string }[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    if ((entry.isDirectory() && entry.name.startsWith("e2e-")) || (entry.isFile() && /^(?:e2e-|real-).*\.log$/.test(entry.name))) {
      if (stat.mtimeMs < cutoff) {
        candidates.push({ label: entry.name, path: full, reason: `stale >${staleDays}d` });
      }
    }
  }
  const programsParent = path.join(root, "programs");
  if (fs.existsSync(programsParent)) {
    const scanProgramsDir = (dir: string, labelPrefix: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.name.startsWith(".corrupt-") || entry.name.startsWith(".building-")) {
          const stat = fs.lstatSync(full, { throwIfNoEntry: false });
          if (stat && stat.mtimeMs < Date.now() - HOUR) {
            candidates.push({ label: `${labelPrefix}/${entry.name}`, path: full, reason: "abandoned build" });
          }
        } else if (dir === programsParent && entry.isDirectory() && !entry.name.startsWith(".")) {
          scanProgramsDir(full, `${labelPrefix}/${entry.name}`);
        }
      }
    };
    scanProgramsDir(programsParent, "programs");
  }
  return pool(candidates, async (item) => ({ ...item, bytes: await size(item.path) }), DU_CONCURRENCY);
}

async function machine(): Promise<MachineItem[]> {
  const home = os.homedir();
  const vsCache = vibestackCacheRoot();
  const pnpm = onPath("pnpm");
  const store = pnpm ? await run(pnpm, ["store", "path"], { cwd: home, timeout: 30_000 }).then(({ stdout }) => stdout.trim(), () => "") : "";
  const items = [
    { label: "Vibestack cache", path: vsCache, free: `${vibestackCommand("clean --machine --apply")} (removes stale e2e-* checkouts, logs, and old program views)` },
    { label: "Vibestack isolated programs", path: path.join(vsCache, "programs"), free: "rm -rf ~/.cache/vibestack/programs (rebuilt automatically when needed)" },
    { label: "Claude Code transcripts", path: path.join(home, ".claude", "projects"), free: "set cleanupPeriodDays in ~/.claude/settings.json; Claude Code deletes older transcripts" },
    { label: "Codex sessions", path: path.join(home, ".codex", "sessions"), free: "find ~/.codex/sessions -type f -mtime +30 -delete" },
    { label: "Android emulator images", path: path.join(home, ".android", "avd"), free: "avdmanager list avd; avdmanager delete avd -n <name>" },
    { label: "Gradle caches", path: path.join(home, ".gradle", "caches"), free: "rm -rf ~/.gradle/caches (downloaded again by the next build)" },
    ...(process.platform === "darwin" ? [
      { label: "iOS Simulator devices", path: path.join(home, "Library", "Developer", "CoreSimulator", "Devices"), free: "xcrun simctl delete unavailable; xcrun simctl list devices, then xcrun simctl erase or delete <name>" },
      { label: "Xcode DerivedData", path: path.join(home, "Library", "Developer", "Xcode", "DerivedData"), free: "rm -rf ~/Library/Developer/Xcode/DerivedData (rebuilt by the next build)" },
    ] : []),
    ...(store ? [{ label: "pnpm store", path: store, free: "pnpm store prune" }] : []),
  ].filter((item) => fs.existsSync(item.path));
  return pool(items, async (item) => ({ ...item, bytes: await size(item.path) }), DU_CONCURRENCY);
}

/** The stale worktrees `vibestack doctor` mentions: what `vibestack clean` removes by default, offline, sizing only those. */
export async function staleWorktrees(cwd: string): Promise<{ count: number; bytes: number } | undefined> {
  if (!(await git(cwd, ["rev-parse", "--git-dir"])).ok) return undefined;
  const stale = (await inventory(cwd, { network: false, idleDays: IDLE_DAYS, sized: (w) => fate(w, false) === "remove" })).worktrees.filter((w) => fate(w, false) === "remove");
  return { count: stale.length, bytes: stale.reduce((sum, w) => sum + (w.bytes ?? 0), 0) };
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(1) : n} ${units[i]}`;
}

const tilde = (p: string) => p.startsWith(os.homedir() + path.sep) ? `~${p.slice(os.homedir().length)}` : p;
const age = (ms: number) => ms < DAY ? `${Math.floor(ms / HOUR)}h` : `${Math.floor(ms / DAY)}d`;

function row(w: Worktree) {
  return {
    path: w.path,
    branch: w.branch,
    head: w.head,
    class: w.class,
    ...(w.detail ? { detail: w.detail } : {}),
    ...(w.relink ? { relink: w.relink } : {}),
    createdAt: w.createdAt ? new Date(w.createdAt).toISOString() : undefined,
    lastUsed: w.lastUsed ? new Date(w.lastUsed).toISOString() : undefined,
    bytes: w.bytes,
    purpose: w.entry?.purpose,
    agent: w.entry?.createdBy.agent,
    session: w.entry?.createdBy.session,
  };
}

function table(rows: string[][]): string {
  const widths = rows.reduce<number[]>((w, r) => r.map((cell, i) => Math.max(w[i] ?? 0, cell.length)), []);
  return rows.map((r) => r.map((cell, i) => i === r.length - 1 ? cell : cell.padEnd(widths[i])).join("  ").trimEnd()).join("\n");
}

const WORKTREE_HEADER = ["class", "made", "used", "size", "path", "branch", "why"];

const worktreeRow = (w: Worktree, now: number) => [
  w.class,
  w.createdAt ? age(now - w.createdAt) : "-",
  w.main || w.missing ? "-" : age(now - w.lastUsed),
  w.bytes === undefined ? "-" : formatBytes(w.bytes),
  tilde(w.path),
  w.branch ?? "(detached)",
  [w.entry?.createdBy.agent !== "unknown" ? w.entry?.createdBy.agent : undefined, w.entry?.purpose, w.detail ?? (w.main ? undefined : CLASSES[w.class].why)].filter(Boolean).join(": "),
];

const worktreeTable = (worktrees: Worktree[], now: number) => table([WORKTREE_HEADER, ...worktrees.map((w) => worktreeRow(w, now))]);

function readFlags(args: string[], known: Record<string, "flag" | "value">): { flags: Record<string, string | true>; rest: string[] } {
  const flags: Record<string, string | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const [name, inline] = args[i].split(/=(.*)/s, 2);
    if (!Object.hasOwn(known, name)) {
      if (name.startsWith("--")) throw new Error(`unknown option ${name}`);
      rest.push(args[i]);
    } else if (known[name] === "flag") flags[name] = true;
    else {
      const value = inline ?? args[++i];
      if (value === undefined) throw new Error(`${name} needs a value`);
      flags[name] = value;
    }
  }
  return { flags, rest };
}

/** How each agent host takes what its SessionStart hook prints, and which agent it stands for. */
const HOSTS: Record<AgentHost, { agent: Agent; say: (text?: string) => string }> = {
  claude: { agent: "claude", say: (text) => text ?? "" },
  codex: { agent: "codex", say: (text) => text ?? "" },
  antigravity: { agent: "gemini", say: (text) => JSON.stringify(text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {}) },
  cursor: { agent: "cursor", say: (text) => JSON.stringify(text ? { additional_context: text } : {}) },
  gemini: { agent: "gemini", say: (text) => JSON.stringify(text ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } } : {}) },
  droid: { agent: "droid", say: (text) => text ?? "" },
};

/** How many 25 ms waits a hook gives the registry's lock before it leaves the worktree to the next adoption. */
const HOOK_WAITS = 40;

/** The linked worktree of a repository that `cwd` is in, with its own git directory, or nothing in a main worktree, a clone or outside git. */
async function linkedWorktree(cwd: string): Promise<{ place: Place; gitDir: string; where: (listed: Listed[]) => Listed | undefined } | undefined> {
  const dirs = await git(cwd, ["rev-parse", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir"]);
  const [gitDir, common] = dirs.out.trim().split("\n");
  if (!dirs.ok || gitDir === common) return undefined;
  const place = await repository(cwd);
  return { place, gitDir, where: (listed) => listed.find((w) => w.path !== place.main && real(w.path) === place.current) };
}

/**
 * `post-checkout <old> <new> <flag> [--tty]`: register a worktree `git worktree add` just made, with who made it. It is
 * the first word on a new worktree, so its entry replaces one adopted just now and whatever a worktree that was at the
 * path before this one's git directory was made left. Git sends the same all-zero `<old>` on a checkout out of an unborn
 * branch, so an entry made since stays as it is; `worktrees add` writes its own entry after.
 */
async function postCheckout(cwd: string, [old = "", , flag, ...rest]: string[]) {
  const linked = /^0+$/.test(old) && flag === "1" ? await linkedWorktree(cwd) : undefined;
  if (!linked) return;
  const terminal = rest.includes("--tty") || process.stderr.isTTY;
  const gitDirStat = fs.statSync(linked.gitDir);
  const born = Math.floor(gitDirStat.birthtimeMs || gitDirStat.ctimeMs);
  await reconcile(linked.place, (registry, listed, adopted) => {
    const made = linked.where(listed);
    if (!made || !(adopted.has(made.path) || Date.parse(registry.worktrees[made.path].createdAt) < born)) return;
    registry.worktrees[made.path] = { ...(made.branch ? { branch: made.branch } : {}), createdAt: new Date().toISOString(), createdBy: madeBy(made.path, terminal) };
  }, HOOK_WAITS);
}

/** What the agent host sends a hook on stdin; nothing when it sends no JSON object, as the environment and the working directory still say enough. */
function hookInput(): Record<string, unknown> {
  if (process.stdin.isTTY) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(0, "utf8"));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * `session-start --host <host>`: record the session an agent starts in a linked worktree, and ask it for the worktree's
 * purpose when none is recorded. Grok Build runs both Claude Code's and Cursor's project hooks and reads no SessionStart
 * output, so only Cursor's, whose file is committed, records its session, and neither asks.
 */
async function sessionStart(host: AgentHost): Promise<string | undefined> {
  const environment = agentOfEnvironment();
  const grok = environment?.agent === "grok";
  if (grok && host !== "cursor") return undefined;
  const input = hookInput();
  const first = (...values: unknown[]) => values.map((v) => Array.isArray(v) ? v[0] : v).find((v): v is string => typeof v === "string" && v !== "");
  const cwd = first(input.cwd, input.workspacePaths, input.workspace_roots) ?? process.cwd();
  const agent = grok ? "grok" : HOSTS[host].agent;
  const session = (grok ? environment.session : undefined) ?? first(input.session_id, input.sessionId, input.conversationId, input.conversation_id);
  const notes = grok ? undefined : notesLineAbove(cwd);
  const linked = await linkedWorktree(cwd);
  if (!linked) return notes;
  let missing: Listed | undefined;
  await reconcile(linked.place, (registry, listed) => {
    const here = linked.where(listed);
    const entry = here && registry.worktrees[here.path];
    if (!here || !entry) return;
    if (entry.createdBy.agent === "unknown") entry.createdBy = madeIn(agent, session);
    else if (entry.createdBy.agent === agent && !entry.createdBy.session && session) entry.createdBy.session = session;
    if (!entry.purpose) missing = here;
  }, HOOK_WAITS);
  const purpose = !grok && missing ? `This worktree, ${missing.path} on ${missing.branch ? `branch ${missing.branch}` : "a detached HEAD"}, has no purpose in ${REGISTRY}. Before anything else, record what it is for: ${noteCommand(linked.place.common, missing.path)}` : undefined;
  return [purpose, notes].filter((said) => said !== undefined).join("\n\n") || undefined;
}

/** `vibestack worktrees hook <post-checkout|session-start|uninstall>`: what git's and the agents' hooks run, through the launcher `vibestack link` writes. A hook never fails its command. */
export async function hookCommand(cwd: string, [sub, ...rest]: string[]): Promise<number> {
  if (sub === "post-checkout") {
    await postCheckout(cwd, rest).catch(() => undefined);
    return 0;
  }
  if (sub === "session-start") {
    const host = AGENT_HOSTS.find((name) => rest.join(" ") === `--host ${name}`);
    if (!host) throw new Error(`usage: vibestack worktrees hook session-start --host <${AGENT_HOSTS.join("|")}>`);
    process.stdout.write(HOSTS[host].say(await sessionStart(host).catch(() => undefined)));
    return 0;
  }
  if (sub === "uninstall" && !rest.length) {
    const removed = unlinkWorktreeHook(cwd, (message) => console.warn(`note: ${message}`));
    console.log(removed.length ? `removed: ${removed.join(", ")}` : "no worktree hook to remove");
    return 0;
  }
  throw new Error("usage: vibestack worktrees hook uninstall");
}

/** `vibestack worktrees [--json]`, `vibestack worktrees add <name> --purpose <text> [--base <ref>]`, `vibestack worktrees note <path> <purpose>` and `vibestack worktrees hook …`. */
export async function worktreesCommand(cwd: string, args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "hook") return hookCommand(cwd, rest);
  if (sub === "add") {
    const { flags, rest: names } = readFlags(rest, { "--purpose": "value", "--base": "value" });
    const [name] = names;
    if (names.length !== 1 || typeof flags["--purpose"] !== "string") throw new Error("usage: vibestack worktrees add <name> --purpose <text> [--base <ref>]");
    console.log(await addWorktree(cwd, name, flags["--purpose"], typeof flags["--base"] === "string" ? flags["--base"] : undefined));
    return 0;
  }
  if (sub === "note") {
    if (rest.length !== 2) throw new Error("usage: vibestack worktrees note <path> <purpose>");
    const place = await repository(cwd);
    const named = path.resolve(cwd, rest[0]);
    const top = await git(named, ["rev-parse", "--show-toplevel"]);
    const target = real(top.ok ? top.out.trim() : named);
    await reconcile(place, (registry, listed) => {
      const match = listed.find((w) => w.path !== place.main && real(w.path) === target);
      if (!match) throw new Error(`${rest[0]} is not a linked worktree of ${place.main}`);
      registry.worktrees[match.path].purpose = rest[1];
    });
    return 0;
  }
  const { flags, rest: extra } = readFlags(args, { "--json": "flag" });
  if (extra.length) throw new Error("usage: vibestack worktrees [--json] | add <name> --purpose <text> [--base <ref>] | note <path> <purpose> | hook uninstall");
  const repo = await inventory(cwd, { network: false, idleDays: IDLE_DAYS, sized: (w) => !w.main });
  if (flags["--json"]) console.log(JSON.stringify({ repo: repo.main, base: repo.base, worktrees: repo.worktrees.map(row) }));
  else console.log(worktreeTable(repo.worktrees, Date.now()));
  return 0;
}

async function seedBuildCaches(main: string, target: string) {
  const candidates = [".cache/eslint", ".cache/vitest/modules", "node_modules/.vite"];
  for (const rel of candidates) {
    const src = path.join(main, rel);
    const dst = path.join(target, rel);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    if (rel.startsWith("node_modules/") && !fs.existsSync(path.join(target, "node_modules"))) continue;
    if (!rel.startsWith("node_modules/") && !(await git(target, ["check-ignore", "-q", "--no-index", rel])).ok) continue;
    const parent = path.dirname(dst);
    const stage = path.join(parent, `.seed-${path.basename(dst)}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      fs.mkdirSync(parent, { recursive: true });
      fs.cpSync(src, stage, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
      try { fs.renameSync(stage, dst); } catch { /* concurrent seed */ }
    } catch { /* best-effort warm cache seed */ } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
}

/** A worktree at `.worktrees/<name>` on a new branch `<name>` from the freshly fetched base, with no upstream until it is pushed. */
async function addWorktree(cwd: string, name: string, purpose: string, base?: string): Promise<string> {
  const place = await repository(cwd);
  const { main } = place;
  const dir = name.replaceAll("/", "-");
  if (!(await git(main, ["check-ref-format", "--branch", name])).ok || dir.startsWith(".")) throw new Error(`${name} cannot name a worktree and its branch`);
  const from = base ?? await baseRef(main) ?? "HEAD";
  if (from.startsWith("-")) throw new Error(`${from} cannot name a base revision`);
  if (!base && from.startsWith("origin/")) await git(main, ["fetch", "--quiet", "origin", from.slice("origin/".length)]);
  await ensureIgnored(place);
  const target = path.join(main, WORKTREE_DIR, dir);
  const added = await git(main, ["worktree", "add", "--no-track", "-b", name, "--", target, from]);
  if (!added.ok) throw new Error(added.out.trim());
  let made = target;
  await reconcile(place, (registry, listed) => {
    made = listed.find((w) => real(w.path) === real(target))?.path ?? target;
    registry.worktrees[made] = { branch: name, base: from, createdAt: new Date().toISOString(), purpose, createdBy: madeBy(made, Boolean(process.stdin.isTTY)) };
  });
  await seedBuildCaches(main, made);
  return made;
}

export function cleanDaysOf(raw: string | undefined): number {
  if (raw === undefined) return IDLE_DAYS;
  return /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
}

/** `vibestack clean [--json] [--apply] [--idle] [--orphans] [--machine] [--days N]`: what stale worktrees and agent leftovers take, and with `--apply` their removal. */
export async function cleanCommand(cwd: string, args: string[]): Promise<number> {
  const { flags, rest } = readFlags(args, { "--json": "flag", "--apply": "flag", "--idle": "flag", "--orphans": "flag", "--machine": "flag", "--days": "value" });
  if (rest.length) throw new Error("usage: vibestack clean [--json] [--apply] [--idle] [--orphans] [--machine] [--days N]");
  const days = cleanDaysOf(flags["--days"]);
  if (!Number.isInteger(days) || days < 1) throw new Error("--days must be a whole number of days, at least 1");
  const idle = Boolean(flags["--idle"]);
  const withOrphans = Boolean(flags["--orphans"]);
  const withMachine = Boolean(flags["--machine"]);
  const repo = await inventory(cwd, { network: true, idleDays: days, sized: (w) => fate(w, idle) === "remove", orphans: true });
  const [left, other, staleCache] = await Promise.all([
    withOrphans || withMachine ? pool(repo.orphans, async (o) => ({ ...o, bytes: await size(o.path) }), DU_CONCURRENCY) : repo.orphans,
    withMachine ? machine() : [],
    withMachine ? staleVibestackCache() : [],
  ]);
  const doomed = repo.worktrees.filter((w) => fate(w, idle) === "remove");
  const loose = withOrphans ? left.filter((o) => !o.nested) : [];
  const relinks = repo.worktrees.flatMap((w) => w.class === "moved" && w.relink ? [w.relink] : []);
  const reclaimable = doomed.reduce((sum, w) => sum + (w.bytes ?? 0), 0)
    + loose.reduce((sum, o) => sum + (o.bytes ?? 0), 0)
    + (withMachine ? staleCache.reduce((sum, c) => sum + c.bytes, 0) : 0);
  const report = {
    repo: repo.main,
    base: repo.base,
    applied: Boolean(flags["--apply"]),
    worktrees: repo.worktrees.map((w) => ({ ...row(w), does: fate(w, idle) })),
    orphans: left.map((o) => ({ ...o, removes: loose.includes(o) })),
    machine: other,
    ...(withMachine ? { cacheCleanup: staleCache } : {}),
    reclaimable,
  };
  if (!flags["--apply"]) {
    if (flags["--json"]) console.log(JSON.stringify(report));
    else console.log(describe(repo, doomed, left, other, staleCache, { idle, withOrphans, withMachine, reclaimable }));
    return 0;
  }
  const freeBefore = free(repo.main);
  const failed: { path: string; error: string }[] = [];
  const removed: string[] = [];
  const repaired: string[] = [];
  if (relinks.length) {
    const fixed = await git(repo.main, ["worktree", "repair", "--", ...relinks]);
    if (fixed.ok) repaired.push(...relinks);
    else failed.push({ path: repo.main, error: fixed.out.trim() });
  }
  for (const w of doomed) {
    const gone = await git(repo.main, ["-c", "status.showUntrackedFiles=normal", "worktree", "remove", "--", w.path]);
    if (!gone.ok) { failed.push({ path: w.path, error: gone.out.trim() }); continue; }
    removed.push(w.path);
    if (!w.integrated || !w.branch || !w.head) continue;
    const tip = await git(repo.main, ["rev-parse", "--verify", "-q", `refs/heads/${w.branch}`]);
    if (tip.ok && tip.out.trim() === w.head) await git(repo.main, ["branch", "-D", "--", w.branch]);
  }
  for (const o of loose) {
    try { fs.rmSync(o.path, { recursive: true, force: true }); removed.push(o.path); } catch (e) { failed.push({ path: o.path, error: (e as Error).message }); }
  }
  for (const c of withMachine ? staleCache : []) {
    try { fs.rmSync(c.path, { recursive: true, force: true }); removed.push(c.path); } catch (e) { failed.push({ path: c.path, error: (e as Error).message }); }
  }
  await reconcile(await repository(repo.main), (registry, listed) => {
    for (const { path: was, relink } of repo.worktrees) {
      const entry = registry.worktrees[was];
      const moved = relink && listed.find((l) => real(l.path) === real(relink))?.path;
      if (entry && moved && moved !== was) registry.worktrees[moved] = entry;
    }
  });
  const freeAfter = free(repo.main);
  if (flags["--json"]) console.log(JSON.stringify({ ...report, removed, repaired, failed, freeBefore, freeAfter }));
  else {
    for (const where of repaired) console.log(`repaired ${tilde(where)}`);
    for (const where of removed) console.log(`removed ${tilde(where)}`);
    for (const { path: where, error } of failed) console.log(`✗ ${tilde(where)}: ${error}`);
    console.log(`free space ${formatBytes(freeBefore)} → ${formatBytes(freeAfter)} (estimated ${formatBytes(reclaimable)})`);
  }
  return failed.length ? 1 : 0;
}

function describe(repo: Repo, doomed: Worktree[], left: Orphan[], other: MachineItem[], staleCache: CacheCleanupItem[], options: { idle: boolean; withOrphans: boolean; withMachine: boolean; reclaimable: number }): string {
  const now = Date.now();
  const lines: string[] = [`${tilde(repo.main)}, base ${repo.base ?? "(none found)"}`];
  const section = (title: string, worktrees: Worktree[]) => { if (worktrees.length) lines.push("", title, worktreeTable(worktrees, now)); };
  const named: Class[] = ["moved", "stranded", "nested", "gone", "offline"];
  section("removes:", doomed);
  section("review (`--apply` relinks moved ones with `git worktree repair`):", repo.worktrees.filter((w) => named.includes(w.class)));
  const kept = new Map<Class, number>();
  for (const w of repo.worktrees) if (!doomed.includes(w) && !named.includes(w.class) && w.class !== "main") kept.set(w.class, (kept.get(w.class) ?? 0) + 1);
  if (kept.size) lines.push("", `keeps: ${[...kept].map(([c, n]) => `${n} ${c}${c === "idle" ? " (--idle removes)" : ""}`).join(", ")}`);
  const loose = left.filter((o) => !o.nested);
  const held = left.flatMap((o) => o.nested ? [[tilde(o.path), tilde(o.nested)]] : []);
  if (loose.length && loose.every((o) => o.bytes !== undefined)) {
    const total = loose.reduce((sum, o) => sum + (o.bytes ?? 0), 0);
    lines.push("", `orphans, ${formatBytes(total)}${options.withOrphans ? "" : " (--orphans removes)"}:`, table([["size", "path"], ...[...loose].sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0)).map((o) => [formatBytes(o.bytes ?? 0), tilde(o.path)])]));
  } else if (loose.length) lines.push("", `${loose.length} orphan checkouts under the agents' worktree directories, of repositories no longer at their paths (--orphans sizes and removes them)`);
  if (held.length) lines.push("", "orphans kept, a repository inside holds changes or commits no remote has:", table([["path", "repository"], ...held]));
  if (staleCache.length) {
    const total = staleCache.reduce((sum, c) => sum + c.bytes, 0);
    lines.push("", `stale Vibestack cache entries, ${formatBytes(total)} (--machine --apply removes):`, table([["size", "path", "why"], ...[...staleCache].sort((a, b) => b.bytes - a.bytes).map((c) => [formatBytes(c.bytes), tilde(c.path), c.reason])]));
  }
  if (other.length) lines.push("", "elsewhere on this machine (not removed):", table([["what", "size", "path", "frees it"], ...other.map((m) => [m.label, formatBytes(m.bytes), tilde(m.path), m.free])]));
  else if (!options.withMachine) lines.push("", "--machine also sizes transcripts, agent sessions, emulator and simulator images and caches");
  const removable = doomed.length || (options.withOrphans && loose.length) || (options.withMachine && staleCache.length);
  lines.push("", removable ? `reclaimable ${formatBytes(options.reclaimable)}: run \`${vibestackCommand("clean --apply")}${options.idle ? " --idle" : ""}${options.withOrphans ? " --orphans" : ""}${options.withMachine && staleCache.length ? " --machine" : ""}\`` : "nothing to remove");
  return lines.join("\n");
}
