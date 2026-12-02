// A worktree's files as git objects, and the one primitive that moves files
// between two states. Runs on both sides: the client snapshots the laptop and
// applies outputs back; the box applies the laptop's edits and snapshots its
// outputs. Imports only node:* so the directory can be copied to a box as is.
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Sha } from "./wire.ts";

/** Where git plumbing runs. `indexFile` is a private index: the user's index is never written. */
export interface Repo {
  readonly worktree: string;
  readonly indexFile: string;
}

export interface Snapshot {
  /** A commit whose tree is the worktree's files and whose parent is `head`. Deterministic. */
  readonly commit: Sha;
  readonly tree: Sha;
  readonly head: Sha | null;
  /** Untracked files over the size cap: reported, never sent. */
  readonly skipped: readonly string[];
}

export interface SnapshotOptions {
  /** Ignored paths that still travel (secret files, outputs): globs relative to the worktree. */
  readonly include: readonly string[];
  readonly maxFileBytes: number;
}

export const IDENTITY = {
  GIT_AUTHOR_NAME: "vibestack remote", GIT_AUTHOR_EMAIL: "remote@vibestack.invalid", GIT_AUTHOR_DATE: "1970-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "vibestack remote", GIT_COMMITTER_EMAIL: "remote@vibestack.invalid", GIT_COMMITTER_DATE: "1970-01-01T00:00:00Z",
};

export function git(cwd: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv; input?: string | Buffer } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", args as string[], {
      cwd, env: { ...process.env, ...options.env }, encoding: "buffer", maxBuffer: 1 << 30,
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(`git ${args.slice(0, 3).join(" ")}: ${stderr.toString().trim() || error.message}`));
      else resolve(stdout);
    });
    if (options.input !== undefined) child.stdin!.end(options.input);
  });
}

const text = async (cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv) => (await git(cwd, args, { env })).toString().trim();
const NUL = "\0";

/**
 * Expands include globs over the files git sees: tracked, untracked and
 * ignored. Git does the walk, so it prunes by pattern prefix, never enters
 * node_modules, nested repositories, worktrees or submodules (which `git add`
 * would refuse; `submodules` adds their tracked files, for reading), and stays fast in a big worktree; `matchesGlob` then keeps
 * the glob semantics exact (git's `**` also matches dot directories).
 * Brace patterns are not expanded.
 */
export function expandInclude(worktree: string, include: readonly string[], { submodules = false } = {}): string[] {
  if (include.length === 0) return [];
  const list = (flags: readonly string[]) => execFileSync("git", ["ls-files", "-z", ...flags, "--", ...include.map((glob) => `:(glob)${glob}`)], {
    cwd: worktree, encoding: "buffer", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"],
  }).toString();
  // Files inside submodules are listed only when asked: a snapshot cannot add them, a digest must read them.
  const listed = list(["-c", "-o", "-x", "node_modules"]) + (submodules && fs.existsSync(path.join(worktree, ".gitmodules")) ? NUL + list(["--recurse-submodules", "-c"]) : "");
  const found = new Set(listed.split(NUL).filter((file) =>
    file && !file.endsWith("/") && !file.split("/").some((part) => part === "node_modules" || part === ".git")
    && include.some((glob) => path.matchesGlob(file, glob))));
  return [...found].filter((file) => {
    try { return fs.statSync(path.join(worktree, file)).isFile(); } catch { return false; }
  }).sort();
}

/**
 * Captures the worktree as a commit without touching the user's index, refs
 * or working files. The stat cache in `indexFile` keeps warm runs cheap;
 * the first run seeds it from the worktree's own index.
 */
export async function snapshot(repo: Repo, options: SnapshotOptions): Promise<Snapshot> {
  const { worktree } = repo;
  const head = await text(worktree, ["rev-parse", "--verify", "-q", "HEAD"]).catch(() => "") || null;
  const scratch = `${repo.indexFile}.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  const env = { GIT_INDEX_FILE: scratch };
  try {
    if (fs.existsSync(repo.indexFile)) fs.copyFileSync(repo.indexFile, scratch);
    else {
      const own = await text(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
      if (fs.existsSync(own)) fs.copyFileSync(own, scratch);
      else if (head) await git(worktree, ["read-tree", head], { env });
    }
    const untracked = (await git(worktree, ["ls-files", "-z", "-o", "--exclude-standard"], { env })).toString().split(NUL).filter(Boolean);
    const skipped = untracked.filter((file) => {
      try { return fs.lstatSync(path.join(worktree, file)).size > options.maxFileBytes; } catch { return false; }
    });
    const pathspec = [".", ...skipped.map((file) => `:(exclude,literal)${file}`)];
    await git(worktree, ["-c", "core.untrackedCache=true", "add", "-A", "--", ...pathspec], { env });
    const included = expandInclude(worktree, options.include).filter((file) => !skipped.includes(file));
    if (included.length) await git(worktree, ["add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, input: included.join(NUL) });
    const tree = await text(worktree, ["write-tree"], env);
    const commit = await text(worktree, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", "vibestack remote snapshot"], { ...env, ...IDENTITY });
    fs.renameSync(scratch, repo.indexFile);
    return { commit, tree, head, skipped };
  } finally {
    fs.rmSync(scratch, { force: true });
  }
}

/** `base` plus the files `from` adds to it that `keep` accepts, as a commit on `base`; `base` itself when there are none. */
export async function withAdded(repo: string, base: Sha, from: Sha, keep: (file: string) => boolean): Promise<{ readonly commit: Sha; readonly tree: Sha }> {
  const tree = await text(repo, ["rev-parse", `${base}^{tree}`]);
  const raw = (await git(repo, ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", "--diff-filter=A", base, from])).toString().split(NUL);
  const entries: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, mode, , blob] = raw[i]!.split(" ");
    if (keep(raw[i + 1]!)) entries.push(`${mode} ${blob}\t${raw[i + 1]}`);
  }
  if (!entries.length) return { commit: base, tree };
  const env = { GIT_INDEX_FILE: path.join(repo, `index.${process.pid}.${Math.random().toString(36).slice(2, 8)}`) };
  try {
    await git(repo, ["read-tree", base], { env });
    await git(repo, ["update-index", "-z", "--index-info"], { env, input: entries.join(NUL) + NUL });
    const added = await text(repo, ["write-tree"], env);
    return { commit: await text(repo, ["commit-tree", added, "-p", base, "-m", "vibestack remote outputs"], { ...env, ...IDENTITY }), tree: added };
  } finally {
    fs.rmSync(env.GIT_INDEX_FILE, { force: true });
  }
}

export interface Entry { readonly blob: Sha; readonly mode: string }
export interface PathDelta { readonly path: string; readonly base: Entry | null; readonly target: Entry | null }

/**
 * `target-wins`: the box takes the laptop's news whatever is on disk.
 * `keep-if-edited`: an output lands only where the file still equals base.
 */
export type Priority = "target-wins" | "keep-if-edited";

export type Step =
  | { readonly kind: "write"; readonly path: string; readonly entry: Entry }
  | { readonly kind: "delete"; readonly path: string }
  | { readonly kind: "same"; readonly path: string }
  | { readonly kind: "kept"; readonly path: string; readonly entry: Entry | null };

const sameEntry = (a: Entry | null, b: Entry | null) => a === b || (a !== null && b !== null && a.blob === b.blob && a.mode === b.mode);

/**
 * Pure. `current` is what is on disk now (null when absent). `ours` says the
 * runner itself wrote that content last (an earlier output), so nobody edited it.
 */
export function planDelta(delta: readonly PathDelta[], current: (file: string) => Entry | null, priority: Priority, ours: (file: string, entry: Entry | null) => boolean = () => false): Step[] {
  return delta.map(({ path: file, base, target }): Step => {
    const now = current(file);
    if (sameEntry(now, target)) return { kind: "same", path: file };
    if (priority === "keep-if-edited" && !sameEntry(now, base) && !ours(file, now)) return { kind: "kept", path: file, entry: target };
    return target ? { kind: "write", path: file, entry: target } : { kind: "delete", path: file };
  });
}

/** A path a sync may write: relative, inside the worktree, never into a .git directory. */
export const safePath = (file: string) => !file.startsWith("/") && !file.split("/").some((part) => part === ".." || part === ".git" || part === "");

/** The changed paths between two trees or commits; submodules (gitlinks) are left to git. */
export async function diffTrees(worktree: string, base: Sha, target: Sha): Promise<PathDelta[]> {
  const raw = (await git(worktree, ["diff-tree", "-r", "-z", "--no-renames", "--no-commit-id", base, target])).toString();
  const parts = raw.split(NUL);
  const out: PathDelta[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i]!.replace(/^:/, "").split(" ");
    const file = parts[i + 1]!;
    const [oldMode, newMode, oldBlob, newBlob] = meta as [string, string, string, string];
    if (oldMode === "160000" || newMode === "160000") continue;
    const entry = (mode: string, blob: string): Entry | null => (/^0+$/.test(mode) ? null : { mode, blob });
    out.push({ path: file, base: entry(oldMode, oldBlob), target: entry(newMode, newBlob) });
  }
  return out;
}

/** What is on disk for each path, hashed the way `git add` would. */
async function onDisk(worktree: string, files: readonly string[]): Promise<Map<string, Entry | null>> {
  const result = new Map<string, Entry | null>();
  const regular: string[] = [];
  for (const file of files) {
    const full = path.join(worktree, file);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(full); } catch { result.set(file, null); continue; }
    if (stat.isSymbolicLink()) {
      const link = fs.readlinkSync(full);
      result.set(file, { mode: "120000", blob: (await git(worktree, ["hash-object", "--stdin"], { input: link })).toString().trim() });
    } else if (stat.isFile()) {
      regular.push(file);
      result.set(file, { mode: stat.mode & 0o111 ? "100755" : "100644", blob: "" });
    } else result.set(file, null);
  }
  if (regular.length) {
    const hashes = (await git(worktree, ["hash-object", "--stdin-paths"], { input: regular.join("\n") + "\n" })).toString().trim().split("\n");
    regular.forEach((file, i) => result.set(file, { ...result.get(file)!, blob: hashes[i]! }));
  }
  return result;
}

/** Streams blobs out of the object store in one `cat-file --batch` process. */
async function readBlobs(worktree: string, blobs: readonly Sha[]): Promise<Map<Sha, Buffer>> {
  const unique = [...new Set(blobs)];
  const out = new Map<Sha, Buffer>();
  if (!unique.length) return out;
  const data = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn("git", ["cat-file", "--batch"], { cwd: worktree, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`git cat-file: ${stderr.trim()}`))));
    child.stdin.end(unique.join("\n") + "\n");
  });
  let offset = 0;
  for (const blob of unique) {
    const eol = data.indexOf(10, offset);
    const header = data.subarray(offset, eol).toString();
    const [sha, type, size] = header.split(" ");
    if (type !== "blob" || sha !== blob) throw new Error(`missing object ${blob}: ${header}`);
    const length = Number(size);
    out.set(blob, data.subarray(eol + 1, eol + 1 + length));
    offset = eol + 1 + length + 1;
  }
  return out;
}

export interface Applied {
  readonly steps: readonly Step[];
  /** Contents of paths that were kept, for saving beside the run. */
  readonly keptContent: ReadonlyMap<string, Buffer>;
}

/**
 * Moves the worktree from `base` to `target` for exactly the paths that
 * differ between them. Unchanged files keep their mtime. Running it twice
 * yields only "same" steps.
 */
/** `spare`: paths whose deletion is skipped (outputs the other side never sends back). */
export async function applyDelta(worktree: string, base: Sha, target: Sha, priority: Priority, ours?: (file: string, entry: Entry | null) => boolean, spare?: (file: string) => boolean): Promise<Applied> {
  const delta = (await diffTrees(worktree, base, target)).filter((d) => !(d.target === null && spare?.(d.path)));
  const unsafe = delta.find((d) => !safePath(d.path));
  if (unsafe) throw new Error(`refusing to write ${JSON.stringify(unsafe.path)}`);
  const disk = await onDisk(worktree, delta.map((d) => d.path));
  const steps = planDelta(delta, (file) => disk.get(file) ?? null, priority, ours);
  const needed = steps.flatMap((step) => (step.kind === "write" || (step.kind === "kept" && step.entry) ? [step.entry!.blob] : []));
  const blobs = await readBlobs(worktree, needed);
  const keptContent = new Map<string, Buffer>();
  const root = path.resolve(worktree);
  for (const step of steps) {
    const full = path.resolve(root, step.path);
    if (step.kind === "kept") { if (step.entry) keptContent.set(step.path, blobs.get(step.entry.blob)!); continue; }
    if (step.kind === "delete") {
      fs.rmSync(full, { force: true });
      removeEmptyParents(root, path.dirname(full));
      continue;
    }
    if (step.kind !== "write") continue;
    const body = blobs.get(step.entry.blob)!;
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const scratch = `${full}.vsr-${process.pid}`;
    if (step.entry.mode === "120000") {
      fs.rmSync(scratch, { force: true });
      fs.symlinkSync(body.toString(), scratch);
    } else {
      fs.writeFileSync(scratch, body, { mode: step.entry.mode === "100755" ? 0o755 : 0o644 });
    }
    try { if (fs.lstatSync(full).isDirectory()) fs.rmSync(full, { recursive: true, force: true }); } catch { /* absent */ }
    fs.renameSync(scratch, full);
  }
  return { steps, keptContent };
}

function removeEmptyParents(root: string, dir: string) {
  while (dir.startsWith(root + path.sep)) {
    try { fs.rmdirSync(dir); } catch { return; }
    dir = path.dirname(dir);
  }
}
