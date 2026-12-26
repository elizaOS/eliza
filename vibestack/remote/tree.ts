// A worktree's files as git objects, and the one primitive that moves files
// between two states. Runs on both sides: the client snapshots the laptop and
// applies outputs back; the box applies the laptop's edits and snapshots its
// outputs. Imports only node:* so the directory can be copied to a box as is.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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

/** `timeoutMs` and `signal` end git and every process it started (SIGKILL): a fetch from a stalled server otherwise never ends. */
export function git(cwd: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv; input?: string | Buffer; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const bounded = options.timeoutMs !== undefined || options.signal !== undefined;
    const child = spawn("git", args, { cwd, env: { ...process.env, ...options.env }, detached: bounded, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    const end = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ } };
    const late = options.timeoutMs === undefined ? undefined : setTimeout(end, options.timeoutMs);
    if (options.signal?.aborted) end();
    else options.signal?.addEventListener("abort", end, { once: true });
    const settle = (failure: string | null) => {
      clearTimeout(late);
      options.signal?.removeEventListener("abort", end);
      if (failure === null) resolve(Buffer.concat(out));
      else reject(new Error(`git ${args.slice(0, 3).join(" ")}: ${Buffer.concat(err).toString().trim() || failure}`));
    };
    child.once("error", (error) => settle(error.message));
    child.once("close", (code, signal) => settle(code === 0 ? null : `exit ${code ?? signal}`));
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input);
  });
}

const text = async (cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv) => (await git(cwd, args, { env })).toString().trim();
const NUL = "\0";

/** Directories an untracked file is looked for in only when a glob names them: caches and build output, large and nobody's source. */
const PRUNED = [".turbo", ".spec-cache", "dist", "gen"];

/** Pure. The `git ls-files` flags that keep the walk for `include` out of node_modules and of every PRUNED directory no glob names. */
export function pruneFlags(include: readonly string[]): string[] {
  const named = (dir: string) => include.some((glob) => glob.split("/").some((part) => part !== "*" && part !== "**" && path.matchesGlob(dir, part)));
  return ["-x", "node_modules", ...PRUNED.filter((dir) => !named(dir)).flatMap((dir) => ["-x", `${dir}/`])];
}

/**
 * Expands include globs over the files git sees: tracked, untracked and
 * ignored. Git does the walk, so it prunes by pattern prefix, never enters
 * node_modules, a PRUNED directory no glob names, nested repositories, worktrees or submodules (which `git add`
 * would refuse; `submodules` adds their tracked files, for reading), and stays fast in a big worktree; `matchesGlob` then keeps
 * the glob semantics exact (git's `**` also matches dot directories).
 * Brace patterns are not expanded.
 */
function filterExpanded(worktree: string, include: readonly string[], listed: string): string[] {
  const found = new Set(listed.split(NUL).filter((file) =>
    file && !file.endsWith("/") && !file.split("/").some((part) => part === "node_modules" || part === ".git")
    && include.some((glob) => path.matchesGlob(file, glob))));
  return [...found].filter((file) => {
    try { return fs.statSync(path.join(worktree, file)).isFile(); } catch { return false; }
  }).sort();
}

export function expandInclude(worktree: string, include: readonly string[], { submodules = false } = {}): string[] {
  if (include.length === 0) return [];
  const patterns = include.map((glob) => `:(glob)${glob}`);
  const list = (flags: readonly string[]) => execFileSync("git", ["ls-files", "-z", ...flags, "--", ...patterns], {
    cwd: worktree, encoding: "buffer", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"],
  }).toString();
  // Files inside submodules are listed only when asked: a snapshot cannot add them, a digest must read them.
  const listed = list(["-c", "-o", ...pruneFlags(include)]) + (submodules && fs.existsSync(path.join(worktree, ".gitmodules")) ? NUL + list(["--recurse-submodules", "-c"]) : "");
  return filterExpanded(worktree, include, listed);
}

export async function expandIncludeAsync(worktree: string, include: readonly string[], { submodules = false } = {}): Promise<string[]> {
  if (include.length === 0) return [];
  const patterns = include.map((glob) => `:(glob)${glob}`);
  const mainList = git(worktree, ["ls-files", "-z", "-c", "-o", ...pruneFlags(include), "--", ...patterns]);
  const subList = submodules && fs.existsSync(path.join(worktree, ".gitmodules"))
    ? git(worktree, ["ls-files", "-z", "--recurse-submodules", "-c", "--", ...patterns])
    : Promise.resolve(Buffer.alloc(0));
  const [mainBuf, subBuf] = await Promise.all([mainList, subList]);
  const listed = subBuf.byteLength ? `${mainBuf.toString()}${NUL}${subBuf.toString()}` : mainBuf.toString();
  return filterExpanded(worktree, include, listed);
}

const lastSnapshots = new Map<string, { head: Sha | null; tree: Sha; commit: Sha }>();

/**
 * Drops from the snapshot's index the files an earlier snapshot added while they were untracked and git now ignores
 * (build output someone has since put in .gitignore or .git/info/exclude): `git add -A` keeps what an index holds. A
 * file HEAD tracks stays, ignored or not, and an ignored file `include` names is added back after.
 */
async function forgetIgnored(worktree: string, head: Sha | null, env: NodeJS.ProcessEnv): Promise<void> {
  const ignored = (await git(worktree, ["ls-files", "-z", "-c", "-i", "--exclude-standard"], { env })).toString().split(NUL).filter(Boolean);
  if (!ignored.length) return;
  const added = head ? new Set((await git(worktree, ["diff-index", "--cached", "-z", "--name-only", "--diff-filter=A", head], { env })).toString().split(NUL)) : null;
  const stale = ignored.filter((file) => !added || added.has(file));
  if (stale.length) await git(worktree, ["update-index", "-z", "--force-remove", "--stdin"], { env, input: stale.join(NUL) + NUL });
}

function cloneIndex(src: string, dest: string) {
  const st = fs.statSync(src);
  fs.copyFileSync(src, dest, fs.constants.COPYFILE_FICLONE);
  fs.utimesSync(dest, st.atime, st.mtime);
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
    if (fs.existsSync(repo.indexFile)) cloneIndex(repo.indexFile, scratch);
    else {
      const own = await text(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
      if (fs.existsSync(own)) cloneIndex(own, scratch);
      else if (head) await git(worktree, ["read-tree", head], { env });
    }
    await forgetIgnored(worktree, head, env);
    const [untrackedBuf, includedAll] = await Promise.all([
      git(worktree, ["ls-files", "-z", "-o", "--exclude-standard"], { env }),
      expandIncludeAsync(worktree, options.include),
    ]);
    const untracked = untrackedBuf.toString().split(NUL).filter(Boolean);
    const skipped = untracked.filter((file) => {
      try { return fs.lstatSync(path.join(worktree, file)).size > options.maxFileBytes; } catch { return false; }
    });
    const skippedSet = new Set(skipped);
    // An untracked nested repository (git lists it as "dir/") would become a gitlink no box can check out, and one with no
    // commit yet makes `git add` fail outright: neither belongs in the snapshot.
    const nested = untracked.filter((file) => file.endsWith("/")).map((dir) => dir.slice(0, -1));
    const pathspec = [".", ...[...skipped, ...nested].map((file) => `:(exclude,literal)${file}`)];
    await git(worktree, ["-c", "core.untrackedCache=true", "add", "-A", "--", ...pathspec], { env });
    const included = includedAll.filter((file) => !skippedSet.has(file));
    if (included.length) await git(worktree, ["add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, input: included.join(NUL) });
    const tree = await text(worktree, ["write-tree"], env);
    const prev = lastSnapshots.get(repo.indexFile);
    const reuse = prev && prev.tree === tree && prev.head === head
      && await git(worktree, ["cat-file", "-e", `${prev.commit}^{commit}`]).then(() => true, () => false);
    const commit = reuse
      ? prev.commit
      : await text(worktree, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", "vibestack remote snapshot"], { ...env, ...IDENTITY });
    lastSnapshots.set(repo.indexFile, { head, tree, commit });
    fs.renameSync(scratch, repo.indexFile);
    return { commit, tree, head, skipped };
  } finally {
    fs.rmSync(scratch, { force: true });
  }
}

/**
 * `base`'s tree with `from`'s side at each path where they differ and `take` accepts the difference, and the
 * differences it took and left. `base` and `from` are commits or trees of `repo`.
 */
export async function overlay(repo: string, base: Sha, from: Sha, take: (delta: PathDelta) => boolean): Promise<{ readonly tree: Sha; readonly taken: readonly PathDelta[]; readonly left: readonly PathDelta[] }> {
  const tree = await text(repo, ["rev-parse", `${base}^{tree}`]);
  const delta = await diffTrees(repo, base, from);
  const taken: PathDelta[] = [];
  const left: PathDelta[] = [];
  for (const d of delta) (take(d) ? taken : left).push(d);
  if (!taken.length) return { tree, taken, left };
  const env = { GIT_INDEX_FILE: path.join(repo, `index.${process.pid}.${Math.random().toString(36).slice(2, 8)}`) };
  try {
    await git(repo, ["read-tree", tree], { env });
    const entries = taken.map(({ path: file, target }) => `${target?.mode ?? "0"} ${target?.blob ?? "0".repeat(tree.length)}\t${file}`);
    await git(repo, ["update-index", "-z", "--index-info"], { env, input: entries.join(NUL) + NUL });
    return { tree: await text(repo, ["write-tree"], env), taken, left };
  } finally {
    fs.rmSync(env.GIT_INDEX_FILE, { force: true });
  }
}

/** `base` plus the files `from` adds to it that `keep` accepts, as a commit on `base`; `base` itself when there are none. */
export async function withAdded(repo: string, base: Sha, from: Sha, keep: (file: string) => boolean): Promise<{ readonly commit: Sha; readonly tree: Sha }> {
  const { tree, taken } = await overlay(repo, base, from, (d) => d.base === null && keep(d.path));
  if (!taken.length) return { commit: base, tree };
  return { commit: await text(repo, ["commit-tree", tree, "-p", base, "-m", "vibestack remote outputs"], IDENTITY), tree };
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
export const safePath = (file: string) => !file.startsWith("/") && !file.split("/").some((part) => part === ".." || part === "." || part === ".git" || part === "");

function isInsideRoot(realRoot: string, candidate: string): boolean {
  return candidate === realRoot || candidate.startsWith(realRoot + path.sep);
}

function inspectAncestors(root: string, relPath: string, throwOnError: boolean): "symlink" | "non-dir" | null {
  const parts = relPath.split("/");
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]!);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(cur); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || !throwOnError) return null;
      throw error;
    }
    if (stat.isSymbolicLink()) return "symlink";
    if (!stat.isDirectory()) return "non-dir";
  }
  return null;
}

const hasSymlinkAncestor = (root: string, relPath: string): boolean => inspectAncestors(root, relPath, false) === "symlink";

function assertNoSymlinkAncestors(root: string, relPath: string): void {
  const bad = inspectAncestors(root, relPath, true);
  if (bad === "symlink") throw new Error(`refusing to traverse symlink ancestor for ${JSON.stringify(relPath)}`);
  if (bad === "non-dir") throw new Error(`refusing to traverse non-directory ancestor for ${JSON.stringify(relPath)}`);
}

function ensureSafeParent(realRoot: string, root: string, full: string, relPath: string): void {
  assertNoSymlinkAncestors(root, relPath);
  const dir = path.dirname(full);
  fs.mkdirSync(dir, { recursive: true });
  const realDir = fs.realpathSync(dir);
  if (!isInsideRoot(realRoot, realDir)) {
    throw new Error(`refusing to write outside worktree for ${JSON.stringify(relPath)}`);
  }
}

function assertSafeSymlinkTarget(realRoot: string, linkFull: string, target: string, relPath: string): void {
  if (!target || path.isAbsolute(target)) {
    throw new Error(`refusing symlink target outside worktree for ${JSON.stringify(relPath)}: ${JSON.stringify(target)}`);
  }
  const realDir = fs.realpathSync(path.dirname(linkFull));
  const resolved = path.resolve(realDir, target);
  if (!isInsideRoot(realRoot, resolved)) {
    throw new Error(`refusing symlink target outside worktree for ${JSON.stringify(relPath)}: ${JSON.stringify(target)}`);
  }
}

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

function hashGitBlob(bytes: Buffer, algo: "sha1" | "sha256"): Sha {
  return createHash(algo).update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

/** What is on disk for each path, hashed the way `git add` would. */
function onDisk(worktree: string, files: readonly string[], algo: "sha1" | "sha256"): Map<string, Entry | null> {
  const result = new Map<string, Entry | null>();
  const root = path.resolve(worktree);
  for (const file of files) {
    if (hasSymlinkAncestor(root, file)) { result.set(file, null); continue; }
    const full = path.join(root, file);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(full); } catch { result.set(file, null); continue; }
    if (stat.isSymbolicLink()) {
      const link = Buffer.from(fs.readlinkSync(full), "utf8");
      result.set(file, { mode: "120000", blob: hashGitBlob(link, algo) });
    } else if (stat.isFile()) {
      const bytes = fs.readFileSync(full);
      result.set(file, { mode: stat.mode & 0o111 ? "100755" : "100644", blob: hashGitBlob(bytes, algo) });
    } else result.set(file, null);
  }
  return result;
}

interface BlobTargets {
  readonly writes: { readonly rel: string; readonly full: string; readonly mode: string }[];
  readonly keptPaths: string[];
}

function commitWriteTarget(scratch: string, full: string) {
  try { if (fs.lstatSync(full).isDirectory()) fs.rmSync(full, { recursive: true, force: true }); } catch { /* absent */ }
  fs.renameSync(scratch, full);
}

const scratchPath = (full: string) => `${full}.vsr-${process.pid}-${randomBytes(4).toString("hex")}`;

/** Streams blobs out of the object store in one `cat-file --batch` process directly to scratch files. */
async function streamBlobs(worktree: string, root: string, realRoot: string, targetsByBlob: Map<Sha, BlobTargets>, keptContent: Map<string, Buffer>): Promise<void> {
  const unique = [...targetsByBlob.keys()];
  if (!unique.length) return;
  await new Promise<void>((resolve, reject) => {
    const child = spawn("git", ["cat-file", "--batch"], { cwd: worktree, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    let failed: Error | null = null;
    let mode: "header" | "body" | "trailing-lf" = "header";
    let blobIndex = 0;
    let headerBuf = "";
    let remaining = 0;
    let primaryFile: { fd: number; scratch: string; full: string } | null = null;
    let duplicateWrites: { readonly rel: string; readonly full: string; readonly mode: string }[] = [];
    let symlinks: { readonly rel: string; readonly full: string }[] = [];
    let keptPaths: string[] = [];
    let memChunks: Buffer[] | null = null;

    const cleanupCurrent = () => {
      if (primaryFile) {
        try { fs.closeSync(primaryFile.fd); } catch { /* ignore */ }
        fs.rmSync(primaryFile.scratch, { force: true });
        primaryFile = null;
      }
      duplicateWrites = [];
      symlinks = [];
      keptPaths = [];
      memChunks = null;
    };

    const abort = (error: Error) => {
      if (failed) return;
      failed = error;
      cleanupCurrent();
      child.kill("SIGTERM");
    };

    const finalizeBlob = () => {
      if (primaryFile) {
        const committed = primaryFile;
        primaryFile = null;
        fs.closeSync(committed.fd);
        commitWriteTarget(committed.scratch, committed.full);
        for (const dup of duplicateWrites) {
          ensureSafeParent(realRoot, root, dup.full, dup.rel);
          const dupScratch = scratchPath(dup.full);
          try {
            try {
              fs.copyFileSync(committed.full, dupScratch, fs.constants.COPYFILE_FICLONE);
            } catch {
              fs.copyFileSync(committed.full, dupScratch);
            }
            fs.chmodSync(dupScratch, dup.mode === "100755" ? 0o755 : 0o644);
            commitWriteTarget(dupScratch, dup.full);
          } catch (error) {
            fs.rmSync(dupScratch, { force: true });
            throw error;
          }
        }
      }
      duplicateWrites = [];
      if (memChunks) {
        const body = memChunks.length === 1 ? memChunks[0]! : Buffer.concat(memChunks);
        for (const link of symlinks) {
          ensureSafeParent(realRoot, root, link.full, link.rel);
          const linkTarget = body.toString();
          assertSafeSymlinkTarget(realRoot, link.full, linkTarget, link.rel);
          const scratch = scratchPath(link.full);
          try {
            fs.symlinkSync(linkTarget, scratch);
            commitWriteTarget(scratch, link.full);
          } catch (error) {
            fs.rmSync(scratch, { force: true });
            throw error;
          }
        }
        for (const keptPath of keptPaths) keptContent.set(keptPath, body);
      }
      symlinks = [];
      keptPaths = [];
      memChunks = null;
    };

    const startBlob = (header: string) => {
      const expected = unique[blobIndex];
      const [sha, type, size] = header.split(" ");
      if (type !== "blob" || sha !== expected) throw new Error(`missing object ${expected}: ${header}`);
      remaining = Number(size);
      if (!Number.isSafeInteger(remaining) || remaining < 0) throw new Error(`invalid blob size for ${expected}: ${header}`);
      const targets = targetsByBlob.get(expected)!;
      keptPaths = targets.keptPaths;
      for (const w of targets.writes) {
        if (w.mode === "120000") {
          symlinks.push({ rel: w.rel, full: w.full });
        } else if (!primaryFile) {
          ensureSafeParent(realRoot, root, w.full, w.rel);
          const scratch = scratchPath(w.full);
          const fileMode = w.mode === "100755" ? 0o755 : 0o644;
          const fd = fs.openSync(scratch, "w", fileMode);
          try {
            fs.fchmodSync(fd, fileMode);
          } catch (error) {
            try { fs.closeSync(fd); } catch { /* ignore */ }
            fs.rmSync(scratch, { force: true });
            throw error;
          }
          primaryFile = { fd, scratch, full: w.full };
        } else {
          duplicateWrites.push(w);
        }
      }
      memChunks = symlinks.length > 0 || keptPaths.length > 0 ? [] : null;
      if (remaining === 0) {
        finalizeBlob();
        mode = "trailing-lf";
      } else {
        mode = "body";
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (failed) return;
      try {
        let pos = 0;
        while (pos < chunk.length) {
          if (mode === "header") {
            const nl = chunk.indexOf(10, pos);
            if (nl === -1) {
              headerBuf += chunk.subarray(pos).toString("utf8");
              return;
            }
            const line = headerBuf + chunk.subarray(pos, nl).toString("utf8");
            headerBuf = "";
            pos = nl + 1;
            startBlob(line);
          } else if (mode === "body") {
            const take = Math.min(remaining, chunk.length - pos);
            const slice = chunk.subarray(pos, pos + take);
            if (primaryFile) {
              let written = 0;
              while (written < slice.length) written += fs.writeSync(primaryFile.fd, slice, written, slice.length - written);
            }
            if (memChunks) memChunks.push(Buffer.from(slice));
            remaining -= take;
            pos += take;
            if (remaining === 0) {
              finalizeBlob();
              mode = "trailing-lf";
            }
          } else {
            pos++;
            blobIndex++;
            mode = "header";
          }
        }
      } catch (error) {
        abort(error instanceof Error ? error : new Error(String(error)));
      }
    });

    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => { cleanupCurrent(); reject(error); });
    child.on("close", (code) => {
      cleanupCurrent();
      if (failed) reject(failed);
      else if (code !== 0) reject(new Error(`git cat-file: ${stderr.trim()}`));
      else if (blobIndex !== unique.length) reject(new Error(`git cat-file: expected ${unique.length} blobs, got ${blobIndex}`));
      else resolve();
    });
    child.stdin.end(unique.join("\n") + "\n");
  });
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
  const allDelta = await diffTrees(worktree, base, target);
  const spared = allDelta.filter((d) => d.target === null && spare?.(d.path));
  const delta = allDelta.filter((d) => !spared.includes(d));
  const unsafe = delta.find((d) => !safePath(d.path));
  if (unsafe) throw new Error(`refusing to write ${JSON.stringify(unsafe.path)}`);
  const algo = target.length === 64 ? "sha256" : "sha1";
  const disk = onDisk(worktree, delta.map((d) => d.path), algo);
  const steps = planDelta(delta, (file) => disk.get(file) ?? null, priority, ours);
  // A write at, above or below a spared deletion cannot land without removing the spared path:
  // commitWriteTarget replaces a directory recursively, and a parent that is a spared file blocks
  // every child. Refuse before deleting or writing anything, so the spared output survives.
  const conflicts = (write: string, sparedPath: string) =>
    write === sparedPath || write.startsWith(`${sparedPath}/`) || sparedPath.startsWith(`${write}/`);
  const conflict = steps.find((step) => step.kind === "write" && spared.some((d) => conflicts(step.path, d.path)));
  if (conflict?.kind === "write") {
    const sparedPath = spared.find((d) => conflicts(conflict.path, d.path))!.path;
    throw new Error(`refusing to write ${JSON.stringify(conflict.path)} over spared ${JSON.stringify(sparedPath)}`);
  }
  const root = path.resolve(worktree);
  const realRoot = fs.realpathSync(root);
  const targetsByBlob = new Map<Sha, BlobTargets>();
  const targetFor = (blob: Sha): BlobTargets => {
    let entry = targetsByBlob.get(blob);
    if (!entry) targetsByBlob.set(blob, entry = { writes: [], keptPaths: [] });
    return entry;
  };
  for (const step of steps) {
    if (step.kind !== "delete") continue;
    assertNoSymlinkAncestors(root, step.path);
    const full = path.resolve(root, step.path);
    fs.rmSync(full, { force: true });
    removeEmptyParents(root, path.dirname(full));
  }
  for (const step of steps) {
    if (step.kind === "delete") continue;
    assertNoSymlinkAncestors(root, step.path);
    const full = path.resolve(root, step.path);
    if (step.kind === "write") {
      targetFor(step.entry.blob).writes.push({ rel: step.path, full, mode: step.entry.mode });
    } else if (step.kind === "kept" && step.entry) {
      targetFor(step.entry.blob).keptPaths.push(step.path);
    }
  }
  const keptContent = new Map<string, Buffer>();
  await streamBlobs(worktree, root, realRoot, targetsByBlob, keptContent);
  return { steps, keptContent };
}

function removeEmptyParents(root: string, dir: string) {
  while (dir.startsWith(root + path.sep)) {
    try { fs.rmdirSync(dir); } catch { return; }
    dir = path.dirname(dir);
  }
}
