import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OLDER_IMAGE, type BoxFacts } from "../adopt.ts";
import { agentDigest, agentFiles } from "../agent.ts";
import { addressOf, boatProvider, boatTypeFor, findKey, jsonValues } from "../boat.ts";
import { jobKey as jobKeyOf } from "../client.ts";
import { depotPaths, forgetOldState, gcDepot, openDepot, upkeep } from "../depot.ts";
import { afterRun, debt, describeImage, imageName, imageOf, recordImage, saveDue, saveImage, type ImageDebt, type ImageFacts } from "../image.ts";
import { bootId, JOIN_FINISHED_MS, judge, keepOn, openJournal, OWED_MS, PREPARE_MS, replaces, stallCpuMs, type JobClock, type JobState, type Lifetime, type Replacing } from "../job.ts";
import { withLock, withLockBy } from "../lock.ts";
import { digest, EXIT_UNAVAILABLE, findWorktree, loadMachine, normalizeOrigin, readState } from "../machine.ts";
import { emptyLedger, type Ledger, type PackRemote } from "../packs.ts";
import { planSetup, provisionDue, toolFingerprint, type ProvisionRecord, type SetupRecord } from "../prepare.ts";
import { BOX_NODE, parseRemoteProject, requirementsFor, route, scriptOf, type Requirements } from "../project.ts";
import { providerFor } from "../provider.ts";
import { applyDelta, planDelta, safePath, snapshot } from "../tree.ts";
import { around, harvest, ledgerAfter, pullPool, seedPool } from "../warm.ts";
import { decodeFromBox, decodeToBox, encode, isJobKey, lineReader, type FromBox, type JobKey, type Link, type Numbered, type RunRecord, type RunRequest, type ToBox } from "../wire.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

function repo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-test-"));
  dirs.push(dir);
  const run = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  run("init", "-q", "-b", "main");
  run("config", "user.email", "t@example.com");
  run("config", "user.name", "t");
  for (const [file, body] of Object.entries(files)) write(dir, file, body);
  run("add", "-A");
  run("commit", "-q", "-m", "initial");
  return dir;
}

const write = (dir: string, file: string, body: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), body);
};

/** A cache home and a directory of stand-in programs (`boat`, `ssh`) a test puts first on PATH. */
function fakeTools() {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-cache-"));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-bin-"));
  dirs.push(cache, bin);
  const script = (name: string, body: string) => { write(bin, name, `#!/bin/sh\n${body}\n`); fs.chmodSync(path.join(bin, name), 0o755); };
  return { cache, bin, script };
}
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8");
const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const opts = { include: ["**/.env"], maxFileBytes: 1024 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(read: () => T | undefined, what: string, ms = 120_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

const BOOTSTRAP = path.join(import.meta.dirname, "..", "bootstrap.sh");
const FAKE_NODE = "9.9.9";
const hasXz = spawnSync("xz", ["--version"]).status === 0;

/**
 * A directory to put first on PATH, standing in for the network and root: its
 * `curl` answers any download with an archive of Node FAKE_NODE, whose `node`
 * prints its version and runs shell scripts and whose `npm install` leaves a
 * `pnpm` that makes node_modules; `sudo` refuses. curl and pnpm record their
 * calls under $HOME.
 */
function fakeToolchain(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-tools-"));
  dirs.push(dir);
  const script = (file: string, body: string) => { write(dir, file, body); fs.chmodSync(path.join(dir, file), 0o755); };
  const pnpm = `#!/bin/sh\necho "$*" >> "$HOME/pnpm-calls"\ncase "$1" in -v) echo 10.0.0 ;; install) mkdir -p node_modules ;; esac\n`;
  script(`dist/node-v${FAKE_NODE}/bin/node`, `#!/bin/bash\nif [ "$1" = -v ]; then echo v${FAKE_NODE}; else exec /bin/bash "$@"; fi\n`);
  script(`dist/node-v${FAKE_NODE}/bin/npm`, `#!/usr/bin/env node\nprintf '%s' '${pnpm}' > "$(dirname "$0")/pnpm" && chmod 755 "$(dirname "$0")/pnpm"\n`);
  execFileSync("tar", ["-cJf", path.join(dir, "node.tar.xz"), "-C", path.join(dir, "dist"), `node-v${FAKE_NODE}`]);
  script("bin/curl", `#!/bin/sh\n{ readlink "$HOME/.vibestack/node" || echo none; } >> "$HOME/curl-calls"\ncat "${path.join(dir, "node.tar.xz")}"\n`);
  script("bin/sudo", "#!/bin/sh\nexit 1\n");
  return path.join(dir, "bin");
}

/** A job key from a short hex seed, as a client's digest would be. */
const jobKey = (seed: string): JobKey => {
  const key = seed.padEnd(32, "0");
  if (!isJobKey(key)) throw new Error(`not a job key: ${key}`);
  return key;
};

describe("snapshot", () => {
  it("captures tracked edits, untracked files and included ignored files without touching the user's index", async () => {
    const dir = repo({ "a.txt": "a\n", ".gitignore": ".env\nnode_modules/\n" });
    write(dir, "a.txt", "changed\n");
    write(dir, "new.txt", "new\n");
    write(dir, ".env", "SECRET=1\n");
    write(dir, "node_modules/x/index.js", "ignored\n");
    write(dir, "big.bin", "x".repeat(2048));
    const indexBefore = fs.readFileSync(path.join(dir, ".git", "index"));
    const snap = await snapshot({ worktree: dir, indexFile: path.join(dir, ".git", "vsr.index") }, opts);
    const files = git(dir, "ls-tree", "-r", "--name-only", snap.commit).split("\n");
    expect(files.sort()).toEqual([".env", ".gitignore", "a.txt", "new.txt"]);
    expect(snap.skipped).toEqual(["big.bin"]);
    expect(git(dir, "show", `${snap.commit}:a.txt`)).toBe("changed");
    expect(snap.head).toBe(git(dir, "rev-parse", "HEAD"));
    expect(fs.readFileSync(path.join(dir, ".git", "index")).equals(indexBefore)).toBe(true);
    expect(git(dir, "diff", "--cached", "--name-only")).toBe("");
  });

  it("is deterministic: the same files give the same commit, and committing them keeps their tree and so the job a command is", async () => {
    const dir = repo({ "a.txt": "a\n" });
    const index = path.join(dir, ".git", "vsr.index");
    const first = await snapshot({ worktree: dir, indexFile: index }, opts);
    const second = await snapshot({ worktree: dir, indexFile: index }, opts);
    expect(second.commit).toBe(first.commit);
    write(dir, "a.txt", "b\n");
    const edited = await snapshot({ worktree: dir, indexFile: index }, opts);
    expect(edited.commit).not.toBe(first.commit);
    git(dir, "commit", "-qam", "the edit, as it is on disk");
    const committed = await snapshot({ worktree: dir, indexFile: index }, opts);
    const inv = { argv: ["pnpm", "check"], script: "check", worktree: findWorktree(dir)!, cwd: dir, env: {} };
    expect({ commit: committed.commit === edited.commit, tree: committed.tree, job: jobKeyOf(inv, committed, {}) })
      .toEqual({ commit: false, tree: edited.tree, job: jobKeyOf(inv, edited, {}) });
    expect(jobKeyOf(inv, first, {})).not.toBe(jobKeyOf(inv, edited, {}));
  });

  it("leaves out files an earlier snapshot took while they were untracked once git ignores them, and keeps an ignored file HEAD tracks", async () => {
    const dir = repo({ "a.txt": "a\n" });
    write(dir, "kept.log", "tracked though ignored\n");
    git(dir, "add", "kept.log");
    git(dir, "commit", "-qm", "kept");
    write(dir, "artifacts/run/out.txt", "output\n");
    const index = path.join(dir, ".git", "vsr.index");
    const tree = async () => git(dir, "ls-tree", "-r", "--name-only", (await snapshot({ worktree: dir, indexFile: index }, opts)).commit).split("\n").sort();
    expect(await tree()).toEqual(["a.txt", "artifacts/run/out.txt", "kept.log"]);
    fs.appendFileSync(path.join(dir, ".git", "info", "exclude"), "/artifacts/\n*.log\n");
    expect(await tree()).toEqual(["a.txt", "kept.log"]);
  });

  it("records deletions of tracked files", async () => {
    const dir = repo({ "a.txt": "a\n", "b.txt": "b\n" });
    fs.rmSync(path.join(dir, "b.txt"));
    const snap = await snapshot({ worktree: dir, indexFile: path.join(dir, ".git", "vsr.index") }, opts);
    expect(git(dir, "ls-tree", "-r", "--name-only", snap.commit)).toBe("a.txt");
  });

  it("leaves out untracked nested repositories, with commits or none yet, and keeps the files beside them", async () => {
    const dir = repo({ "a.txt": "a\n" });
    write(dir, "artifacts/empty/.keep", "");
    execFileSync("git", ["init", "-q"], { cwd: path.join(dir, "artifacts/empty") });
    const full = repo({ "inner.txt": "inner\n" });
    fs.renameSync(full, path.join(dir, "artifacts/full"));
    write(dir, "artifacts/notes.txt", "notes\n");
    const snap = await snapshot({ worktree: dir, indexFile: path.join(dir, ".git", "vsr.index") }, opts);
    expect(git(dir, "ls-tree", "-r", "--name-only", snap.commit).split("\n")).toEqual(["a.txt", "artifacts/notes.txt"]);
  });
});

describe("planDelta", () => {
  const e = (blob: string) => ({ blob, mode: "100644" });
  it("target-wins writes whatever is on disk unless it already matches", () => {
    const steps = planDelta([
      { path: "same", base: e("1"), target: e("2") },
      { path: "edited", base: e("1"), target: e("2") },
      { path: "gone", base: e("1"), target: null },
    ], (file) => ({ same: e("2"), edited: e("9"), gone: e("1") })[file] ?? null, "target-wins");
    expect(steps.map((s) => s.kind)).toEqual(["same", "write", "delete"]);
  });
  it("treats content the runner wrote itself as not edited", () => {
    const steps = planDelta([{ path: "gen.ts", base: e("1"), target: e("3") }], () => e("2"), "keep-if-edited", (_file, entry) => entry?.blob === "2");
    expect(steps.map((s) => s.kind)).toEqual(["write"]);
  });
  it("keep-if-edited only lands where the file still equals base", () => {
    const steps = planDelta([
      { path: "clean", base: e("1"), target: e("2") },
      { path: "edited", base: e("1"), target: e("2") },
      { path: "created", base: null, target: e("2") },
      { path: "conflict-new", base: null, target: e("2") },
    ], (file) => ({ clean: e("1"), edited: e("9"), "conflict-new": e("7") })[file] ?? null, "keep-if-edited");
    expect(steps.map((s) => s.kind)).toEqual(["write", "kept", "write", "kept"]);
  });
});

describe("applyDelta", () => {
  it("moves a worktree between states, keeps mtimes of unchanged files, and is idempotent", async () => {
    const dir = repo({ "keep.txt": "keep\n", "edit.txt": "v1\n", "drop/x.txt": "x\n" });
    const index = path.join(dir, ".git", "vsr.index");
    const base = (await snapshot({ worktree: dir, indexFile: index }, opts)).commit;
    write(dir, "edit.txt", "v2\n");
    write(dir, "add.txt", "added\n");
    fs.rmSync(path.join(dir, "drop"), { recursive: true });
    const target = (await snapshot({ worktree: dir, indexFile: index }, opts)).commit;
    // A second checkout of base plays the box.
    const box = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-box-"));
    dirs.push(box);
    git(dir, "worktree", "add", "-q", "--detach", box, base);
    const old = new Date("2001-01-01T00:00:00Z");
    fs.utimesSync(path.join(box, "keep.txt"), old, old);
    const first = await applyDelta(box, base, target, "target-wins");
    expect(first.steps.map((s) => `${s.kind} ${s.path}`).sort()).toEqual(["delete drop/x.txt", "write add.txt", "write edit.txt"]);
    expect(read(box, "edit.txt")).toBe("v2\n");
    expect(read(box, "add.txt")).toBe("added\n");
    expect(fs.existsSync(path.join(box, "drop"))).toBe(false);
    expect(fs.statSync(path.join(box, "keep.txt")).mtime.getTime()).toBe(old.getTime());
    const again = await applyDelta(box, base, target, "target-wins");
    expect(again.steps.every((s) => s.kind === "same")).toBe(true);
  });

  it("keeps local edits when outputs come back and hands back the box's version", async () => {
    const dir = repo({ "gen/a.ts": "a1\n", "gen/b.ts": "b1\n" });
    const index = path.join(dir, ".git", "vsr.index");
    const base = (await snapshot({ worktree: dir, indexFile: index }, opts)).commit;
    write(dir, "gen/a.ts", "a2-from-box\n");
    write(dir, "gen/b.ts", "b2-from-box\n");
    const result = (await snapshot({ worktree: dir, indexFile: index }, opts)).commit;
    write(dir, "gen/a.ts", "a1\n");
    write(dir, "gen/b.ts", "b-edited-locally\n");
    const { steps, keptContent } = await applyDelta(dir, base, result, "keep-if-edited");
    expect(Object.fromEntries(steps.map((s) => [s.path, s.kind]))).toEqual({ "gen/a.ts": "write", "gen/b.ts": "kept" });
    expect(read(dir, "gen/a.ts")).toBe("a2-from-box\n");
    expect(read(dir, "gen/b.ts")).toBe("b-edited-locally\n");
    expect(keptContent.get("gen/b.ts")?.toString()).toBe("b2-from-box\n");
  });
  it("streams empty files, duplicate blobs, executable bits, and symlinks cleanly", async () => {
    const dir = repo({ "seed.txt": "seed\n" });
    const index = path.join(dir, ".git", "vsr.index");
    const base = (await snapshot({ worktree: dir, indexFile: index }, opts)).commit;
    write(dir, "empty.txt", "");
    write(dir, "dup-a.txt", "same-body\n");
    write(dir, "dup-b.txt", "same-body\n");
    write(dir, "bin/run.sh", "#!/bin/sh\necho hi\n");
    fs.chmodSync(path.join(dir, "bin/run.sh"), 0o755);
    fs.symlinkSync("dup-a.txt", path.join(dir, "link.txt"));
    const target = (await snapshot({ worktree: dir, indexFile: index }, opts)).commit;
    const box = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-stream-"));
    dirs.push(box);
    git(dir, "worktree", "add", "-q", "--detach", box, base);
    await applyDelta(box, base, target, "target-wins");
    expect(read(box, "empty.txt")).toBe("");
    expect(read(box, "dup-a.txt")).toBe("same-body\n");
    expect(read(box, "dup-b.txt")).toBe("same-body\n");
    expect(fs.statSync(path.join(box, "bin/run.sh")).mode & 0o111).not.toBe(0);
    expect(fs.readlinkSync(path.join(box, "link.txt"))).toBe("dup-a.txt");
  });
});

describe("safePath", () => {
  it("never lets a sync write outside the worktree or into a .git directory", () => {
    expect([".gitignore", "a/.github/x.yml", "gen/out.ts"].every(safePath)).toBe(true);
    expect(["../x", "/etc/passwd", ".git/hooks/pre-commit", "sub/.git/config", "a//b"].some(safePath)).toBe(false);
  });
});

describe("project", () => {
  it("rejects unknown keys strictly and ignores them leniently", () => {
    expect(() => parseRemoteProject({ memoryGB: 8 }, "vibestack.json: remote", "strict")).toThrow(/unknown key "memoryGB"/);
    expect(parseRemoteProject({ memoryGB: 8, memoryGb: 4 }, "x", "lenient")).toEqual({ memoryGb: 4 });
    expect(() => parseRemoteProject({ env: ["NOT VALID"] }, "x", "strict")).toThrow(/env/);
    expect(() => parseRemoteProject({ include: ["../secrets"] }, "x", "strict")).toThrow(/include/);
    expect(() => parseRemoteProject({ node: "26" }, "x", "strict")).toThrow(/node must be an exact version/);
    expect(parseRemoteProject({ node: "26.14.0", start: ["db up"] }, "x", "strict")).toEqual({ node: "26.14.0", start: ["db up"] });
    const limits = { timeoutMinutes: 600, commands: { check: { timeoutMinutes: 2880, stallMinutes: 120 } } };
    expect(parseRemoteProject(limits, "x", "strict")).toEqual(limits);
    expect(parseRemoteProject({ commands: { check: { ...limits.commands.check, stallMinute: 1 } } }, "x", "lenient")).toEqual({ commands: limits.commands });
    expect(() => parseRemoteProject({ commands: { check: { stallMinute: 1 } } }, "x", "strict")).toThrow(/unknown key "stallMinute"/);
    expect(() => parseRemoteProject({ commands: { check: { timeoutMinutes: 0 } } }, "x", "strict")).toThrow(/commands\.check\.timeoutMinutes/);
  });

  it("derives per-command requirements, later layers winning", () => {
    const layers = [{ memoryGb: 4, timeoutMinutes: 60 }, parseRemoteProject({ memoryGb: 8, commands: { "*": { timeoutMinutes: 90 }, check: { memoryGb: 24, timeoutMinutes: 180 }, dev: { watch: false }, deploy: { local: true } } }, "x", "strict")];
    expect(requirementsFor(layers, "check").memoryBytes).toBe(24 * 1024 ** 3);
    expect(requirementsFor(layers, "check").lifetime).toMatchObject({ kind: "result", ceilingMs: 180 * 60_000 });
    expect(requirementsFor(layers, "test").memoryBytes).toBe(8 * 1024 ** 3);
    // Setup serves every command, so it runs under the largest command's limit; a local command's does not count.
    expect([requirementsFor(layers, "test").setupMemoryBytes, requirementsFor([{ memoryGb: 2, commands: { deploy: { local: true, memoryGb: 64 } } }], null).setupMemoryBytes]).toEqual([24 * 1024 ** 3, 2 * 1024 ** 3]);
    expect(requirementsFor(layers, "test").lifetime).toMatchObject({ kind: "result", ceilingMs: 90 * 60_000 });
    expect(requirementsFor(layers, null).lifetime).toMatchObject({ kind: "result", ceilingMs: 90 * 60_000 });
    expect(requirementsFor([{ timeoutMinutes: 60 }], null).lifetime).toMatchObject({ kind: "result", ceilingMs: 60 * 60_000 });
    expect(requirementsFor(layers, "studio").watch).toBe(true);
    expect(requirementsFor(layers, "dev:web").watch).toBe(true);
    expect(requirementsFor(layers, "dev").watch).toBe(false);
    expect(requirementsFor(layers, "deploy").local).toBe(true);
    expect(requirementsFor([], null).setup).toEqual(["pnpm install --frozen-lockfile --prefer-offline"]);
    expect(requirementsFor([], null).node).toBe(BOX_NODE);
    expect(requirementsFor([{ node: "26.14.0" }], null).node).toBe("26.14.0");
  });

  it("ends a check by its ceiling and stall window, a command's own before the project's, and a dev server by its client's silence", () => {
    const MIN = 60_000;
    const layers = [{ timeoutMinutes: 600, stallMinutes: 30 }, parseRemoteProject({ commands: { check: { timeoutMinutes: 2880, stallMinutes: 120 }, dev: { timeoutMinutes: 5 } } }, "x", "strict")];
    expect(["test", "check", "dev"].map((script) => requirementsFor(layers, script).lifetime)).toEqual([
      { kind: "result", ceilingMs: 600 * MIN, stallMs: 30 * MIN },
      { kind: "result", ceilingMs: 2880 * MIN, stallMs: 120 * MIN },
      { kind: "service", orphanMs: 12 * 60 * MIN },
    ]);
    expect(requirementsFor([], null).lifetime).toEqual({ kind: "result", ceilingMs: 1440 * MIN, stallMs: 45 * MIN });
    expect(requirementsFor([{ detachHours: 2 }], "dev").lifetime).toEqual({ kind: "service", orphanMs: 120 * MIN });
  });

  it("routes pnpm bookkeeping locally and everything else to the box", () => {
    const needs = (script: string | null): Requirements => requirementsFor([{ commands: { deploy: { local: true } } }], script);
    expect(route("pnpm", ["-v"], needs)).toEqual({ where: "local" });
    expect(route("pnpm", [], needs)).toEqual({ where: "local" });
    expect(route("pnpm", ["config", "get", "registry"], needs)).toEqual({ where: "local" });
    expect(route("pnpm", ["deploy"], needs)).toEqual({ where: "local" });
    expect(route("pnpm", ["check"], needs)).toEqual({ where: "remote", argv: ["pnpm", "check"], script: "check" });
    expect(route("pnpm", ["-C", "apps/web", "run", "test:browser", "--", "-t", "x"], needs))
      .toEqual({ where: "remote", argv: ["pnpm", "-C", "apps/web", "run", "test:browser", "--", "-t", "x"], script: "test:browser" });
    expect(route("pnpx", ["cowsay", "hi"], needs)).toEqual({ where: "remote", argv: ["pnpm", "dlx", "cowsay", "hi"], script: "cowsay" });
    expect(route("npx", ["-y", "quint", "verify"], needs)).toEqual({ where: "remote", argv: ["npx", "-y", "quint", "verify"], script: "quint" });
    expect(route("vsr", ["node", "vibestack/spec.ts", "check"], needs)).toEqual({ where: "remote", argv: ["node", "vibestack/spec.ts", "check"], script: "node" });
    expect(scriptOf("pnpm", ["--filter", "web", "build"])).toBe("build");
    expect(route("pnpm", ["exec", "vibestack", "remote", "enable"], needs)).toEqual({ where: "local" });
    expect(route("vsr", ["node", "vibestack/spec.ts", "remote", "status"], needs)).toEqual({ where: "local" });
    expect(route("pnpm", ["exec", "vibestack", "worktrees", "add", "fix", "--purpose", "x"], needs)).toEqual({ where: "local" });
    expect(route("pnpm", ["exec", "vibestack", "clean", "--apply"], needs)).toEqual({ where: "local" });
    expect(route("pnpm", ["exec", "vibestack", "check"], needs)).toMatchObject({ where: "remote" });
    expect(route("pnpm", ["cli", "device", "--port", "5174"], needs)).toEqual({ where: "local" });
    expect(route("pnpm", ["--filter", "cli", "run", "cli", "device"], needs)).toEqual({ where: "local" });
    expect(route("pnpm", ["cli", "status"], needs)).toEqual({ where: "remote", argv: ["pnpm", "cli", "status"], script: "cli" });
  });

  it("has vsr answer status, help, runs, attach and cancel about this worktree's box and runs itself, and run anything else on the box", () => {
    const needs = (script: string | null): Requirements => requirementsFor([], script);
    expect([[], ["--help"], ["-h"], ["help"], ["status"]].map((args) => route("vsr", args, needs))).toEqual([
      { where: "runner", command: "help", args: [] }, { where: "runner", command: "help", args: [] }, { where: "runner", command: "help", args: [] },
      { where: "runner", command: "help", args: [] }, { where: "runner", command: "status", args: [] },
    ]);
    expect(route("vsr", ["runs"], needs)).toEqual({ where: "runner", command: "runs", args: [] });
    expect(route("vsr", ["attach", "r8k2f1", "--tail", "200"], needs)).toEqual({ where: "runner", command: "attach", args: ["r8k2f1", "--tail", "200"] });
    expect(route("vsr", ["cancel"], needs)).toEqual({ where: "runner", command: "cancel", args: [] });
    expect(route("vsr", ["pull", "gen/traces/**"], needs)).toEqual({ where: "runner", command: "pull", args: ["gen/traces/**"] });
    expect(route("vsr", ["runsomething"], needs)).toEqual({ where: "remote", argv: ["runsomething"], script: "runsomething" });
    expect(route("pnpm", ["runs"], needs)).toEqual({ where: "remote", argv: ["pnpm", "runs"], script: "runs" });
  });
});

describe("wire", () => {
  it("round-trips numbered frames and link lines, and rejects malformed ones", () => {
    const sha = "a".repeat(40);
    expect(decodeToBox(encode({ t: "pushed", state: sha, ref: "refs/vs/k/incoming/1" }, 3))).toEqual({ n: 3, frame: { t: "pushed", state: sha, ref: "refs/vs/k/incoming/1" } });
    expect(decodeFromBox(encode({ t: "port", port: 5173, open: true }, 1))).toEqual({ n: 1, frame: { t: "port", port: 5173, open: true } });
    expect(decodeToBox(encode({ t: "bye" }, 9))).toEqual({ n: 9, frame: { t: "bye" } });
    expect(decodeToBox(encode({ t: "detach" }, 4))).toEqual({ n: 4, frame: { t: "detach" } });
    expect(decodeFromBox(encode({ t: "ask-token" }, 2))).toEqual({ n: 2, frame: { t: "ask-token" } });
    expect([decodeToBox(encode({ t: "token", token: "t0k" }, 2)), decodeToBox(encode({ t: "token", token: null }, 3))]).toEqual([{ n: 2, frame: { t: "token", token: "t0k" } }, { n: 3, frame: { t: "token", token: null } }]);
    expect(() => decodeToBox(JSON.stringify({ n: 2, t: "token", token: 7 }))).toThrow();
    expect(decodeToBox(encode({ t: "hello", seen: 4, client: "c1" }))).toEqual({ t: "hello", seen: 4, client: "c1" });
    expect(decodeToBox(encode({ t: "hello", seen: 0, client: "c1", tail: 200 }))).toEqual({ t: "hello", seen: 0, client: "c1", tail: 200 });
    expect(decodeFromBox(encode({ t: "ack", n: 2, run: "r1" }))).toEqual({ t: "ack", n: 2, run: "r1" });
    expect(decodeFromBox(encode({ t: "attached", run: "r1", startedAt: 5, phase: "running", trimmed: true }))).toEqual({ t: "attached", run: "r1", startedAt: 5, phase: "running", trimmed: true });
    expect(decodeFromBox(encode({ t: "left", followers: 2 }))).toEqual({ t: "left", followers: 2 });
    expect(decodeFromBox(encode({ t: "down", detail: "shutting down" }))).toEqual({ t: "down", detail: "shutting down" });
    expect(decodeFromBox(encode({ t: "gone", why: "restarted" }))).toEqual({ t: "gone", why: "restarted" });
    expect(decodeFromBox(encode({ t: "gone", why: "stopped", detail: "no client" }))).toEqual({ t: "gone", why: "stopped", detail: "no client" });
    expect(() => decodeFromBox(JSON.stringify({ t: "gone", why: "stopped" }))).toThrow();
    expect(() => decodeFromBox(JSON.stringify({ t: "attached", run: "r1", startedAt: 5, phase: "running" }))).toThrow();
    expect(decodeFromBox(encode({ t: "stay-on", by: "laptop", why: "exit 1" }, 7))).toEqual({ n: 7, frame: { t: "stay-on", by: "laptop", why: "exit 1" } });
    expect(() => decodeFromBox(encode({ t: "stay-on", by: "nobody" as "self", why: "" }, 7))).toThrow();
    const run: RunRequest = {
      agent: "a", repoKey: "r", key: "k", worktree: "/w", home: "/h", cwd: "", origin: null, upstream: null, state: sha, tree: sha, head: null, delivered: null,
      argv: ["pnpm", "check"], script: "check", env: {}, needs: requirementsFor([], "check"), job: jobKey("ab"), stayOn: { argv: ["boat", "extend"], everyMs: 600_000, idleMs: 1_800_000 }, packs: null,
    };
    expect(decodeToBox(encode({ t: "start", run }, 1))).toEqual({ n: 1, frame: { t: "start", run } });
    const start = (changed: Record<string, unknown>) => JSON.stringify({ n: 1, t: "start", run: { ...run, ...changed } });
    expect(() => decodeToBox(start({ job: "short" }))).toThrow();
    expect(() => decodeToBox(start({ tree: "short" }))).toThrow();
    expect(() => decodeToBox(start({ upstream: "short" }))).toThrow();
    expect(() => decodeToBox(start({ home: 42 }))).toThrow();
    expect(() => decodeToBox(start({ packs: { apiUrl: "https://x", token: "t", mode: "off" } }))).toThrow();
    expect(() => decodeToBox(start({ stayOn: { argv: [], everyMs: 1, idleMs: 1 } }))).toThrow();
    expect(() => decodeToBox(start({ needs: { ...run.needs, lifetime: { kind: "service" } } }))).toThrow();
    expect(() => decodeToBox(encode({ t: "pushed", state: sha, ref: "refs/heads/main" }, 1))).toThrow();
    expect(() => decodeToBox(encode({ t: "stdin-end" }))).toThrow();
    expect(() => decodeToBox(encode({ t: "stdin-end" }, 0))).toThrow();
    expect(() => decodeToBox(JSON.stringify({ t: "hello", seen: -1, client: "c1" }))).toThrow();
    expect(() => decodeToBox(JSON.stringify({ t: "hello", seen: 0 }))).toThrow();
    expect(() => decodeFromBox(JSON.stringify({ t: "gone" }))).toThrow();
    expect(() => decodeFromBox(encode({ t: "phase", phase: "bogus" as "setup", detail: "" }, 1))).toThrow();
  });

  it("rejects oversized lines in lineReader", () => {
    let overflowed = false;
    const feed = lineReader(() => undefined, { maxLength: 16, onOverflow: () => { overflowed = true; } });
    feed("x".repeat(32));
    expect(overflowed).toBe(true);
    const strict = lineReader(() => undefined, { maxLength: 16 });
    expect(() => strict("x".repeat(32) + "\n")).toThrow(/16/);
  });
});

// A real box agent on this machine: `box.ts run` relays, a detached `box.ts own` runs.
describe("run links", () => {
  const BOX = path.join(import.meta.dirname, "..", "box.ts");
  /** Holds a command until the test writes `go` in its directory; three minutes at most, so a failed test leaves nothing running. */
  const GATE = "n=0; while [ ! -f go ] && [ $n -lt 900 ]; do sleep 0.2; n=$((n+1)); done";

  const isAck = (line: Numbered<FromBox> | Link) => !("frame" in line) && line.t === "ack";

  /** A box home whose bare repository already holds the worktree's commit, a request to run `script` there, and `advance` to commit more files and get their state. */
  function boxFor(script: string, setup: string[] = [], files: Record<string, string> = {}) {
    const dir = repo({ "a.txt": "a\n", ...files });
    // Unix socket paths are short on macOS: keep the box home under /tmp.
    const home = fs.mkdtempSync("/tmp/vsb-");
    dirs.push(home);
    const bare = path.join(home, ".vibestack", "repos", "r.git");
    execFileSync("git", ["init", "-q", "--bare", bare]);
    execFileSync("git", ["push", "-q", bare, "HEAD:refs/heads/main"], { cwd: dir });
    const state = git(dir, "rev-parse", "HEAD");
    const request: RunRequest = {
      agent: "test", repoKey: "r", key: "k", worktree: path.join(home, "wt"), home, cwd: "", origin: null, upstream: null, packs: null,
      state, tree: git(dir, "rev-parse", "HEAD^{tree}"), head: null, delivered: null, argv: ["sh", "-c", script], script: null, env: {},
      needs: { ...requirementsFor([{ setup, include: [] }], null), node: process.versions.node }, job: jobKey("0"), stayOn: null,
    };
    const advance = (changed: Record<string, string>) => {
      for (const [file, body] of Object.entries(changed)) write(dir, file, body);
      execFileSync("git", ["commit", "-q", "-a", "-m", "next"], { cwd: dir });
      execFileSync("git", ["push", "-q", bare, "HEAD:refs/heads/main"], { cwd: dir });
      return git(dir, "rev-parse", "HEAD");
    };
    return { dir, home, bare, request, worktree: path.join(home, "wt"), advance };
  }

  /** One ssh link as the client opens it: `client` names the client process, `key` the job a fresh start joins. */
  function link(
    home: string, runId: string, fresh: boolean,
    { acknowledge = true, client = Math.random().toString(36).slice(2), key, env = {} }: { acknowledge?: boolean; client?: string; key?: JobKey; env?: NodeJS.ProcessEnv } = {},
  ) {
    const child = spawn(process.execPath, [BOX, "run", runId, ...(fresh ? ["new", ...(key ? [key] : [])] : [])], {
      env: { ...process.env, HOME: home, VS_LEASE_MS: "5000", TURBO_API: undefined, TURBO_TOKEN: undefined, ...env }, stdio: ["pipe", "pipe", "pipe"],
    });
    const lines: (Numbered<FromBox> | Link)[] = [];
    child.stdout.on("data", lineReader((line) => lines.push(decodeFromBox(line))));
    // A test that kills the link may still have a ping in flight: that write fails, as a dropped ssh link's would.
    child.stdin.on("error", () => undefined);
    const send = (frame: ToBox | Link, n?: number) => { if (child.stdin.writable) child.stdin.write(encode(frame, n)); };
    const hello = (seen: number) => send({ t: "hello", seen, client });
    const frames = () => lines.filter((line): line is Numbered<FromBox> => "frame" in line);
    let acknowledging = acknowledge;
    // Like the client: acknowledge what arrived, often enough to keep the lease.
    const ping = setInterval(() => { if (acknowledging && lines.some(isAck)) send({ t: "ack", n: frames().at(-1)?.n ?? 0 }); }, 200);
    /** From now on the link acknowledges nothing, as a client that dies before it takes what comes next. */
    const fallSilent = () => { acknowledging = false; };
    const closed = new Promise<void>((resolve) => child.on("close", () => { clearInterval(ping); resolve(); }));
    const find = <T extends FromBox["t"]>(t: T) => frames().find((line) => line.frame.t === t);
    return { child, client, lines, send, hello, frames, find, closed, fallSilent };
  }

  /** A first link that starts `request` as `runId` and, like the client, acknowledges the run. */
  async function startRun(home: string, runId: string, request: RunRequest, acknowledge = true, env: NodeJS.ProcessEnv = {}) {
    const first = link(home, runId, true, { acknowledge, key: request.job, env });
    first.hello(0);
    first.send({ t: "start", run: request }, 1);
    if (acknowledge) {
      await until(() => first.lines.find(isAck), "the box's ack");
      first.send({ t: "ack", n: 0 });
    }
    return first;
  }

  const text = (frames: readonly Numbered<FromBox>[], stream: "out" | "err" = "out") =>
    frames.map(({ frame }) => (frame.t === stream ? Buffer.from(frame.data, "base64").toString() : "")).join("");
  const records = (home: string): RunRecord[] => {
    const file = path.join(home, ".vibestack", "runs.jsonl");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as RunRecord) : [];
  };
  /** What the box holds for runs: owner sockets and logs, job directories, and the job keys a start joins. */
  const runsLeft = (home: string) => [
    ...fs.readdirSync(path.join(home, ".vibestack", "runs")).filter((name) => name !== "by-job"),
    ...(fs.existsSync(path.join(home, ".vibestack", "runs", "by-job")) ? fs.readdirSync(path.join(home, ".vibestack", "runs", "by-job")) : []),
  ];
  const owned = (home: string, runId: string) => fs.existsSync(path.join(home, ".vibestack", "runs", `${runId}.sock`));

  it("keeps a run going through a dropped link and replays exactly what the client missed", async () => {
    const { home, request, worktree } = boxFor("for i in 1 2 3 4 5 6; do echo $i; sleep 0.3; done; echo done > out.txt");
    const first = await startRun(home, "drop-1", request);
    await until(() => (text(first.frames()).includes("2\n") ? true : undefined), "output 2");
    first.child.kill("SIGKILL");
    await first.closed;
    const seen = first.frames().at(-1)!.n;

    const second = link(home, "drop-1", false, { client: first.client });
    second.hello(seen);
    second.send({ t: "ack", n: seen });
    const exit = await until(() => second.find("exit"), "the exit frame");
    const replayed = second.frames().map((line) => line.n);
    expect(replayed[0]).toBe(seen + 1);
    expect(replayed).toEqual(replayed.map((_, i) => seen + 1 + i));
    expect(text([...first.frames(), ...second.frames()])).toBe("1\n2\n3\n4\n5\n6\n");
    expect(exit.frame.t === "exit" && exit.frame.record).toMatchObject({ runId: "drop-1", outcome: "exited", exitCode: 0 });
    expect(second.find("result")).toBeDefined();
    expect(second.lines.some((line) => !("frame" in line) && line.t === "attached")).toBe(false);
    expect(fs.readFileSync(path.join(worktree, "out.txt"), "utf8")).toBe("done\n");
    second.send({ t: "bye" }, 2);
    await second.closed;
    await until(() => (runsLeft(home).length === 0 ? true : undefined), "the owner to exit and forget the job");
  }, 300_000);

  it("keeps a check going with no client for longer than the lease and through a client that joins and leaves unheard, gives the next start of the same command every line once and the exit, and again from its journal after the owner left", async () => {
    const { home, request, worktree } = boxFor(`for i in 1 2 3; do echo $i; done; ${GATE}; for i in 4 5 6; do echo $i; done; echo done > out.txt`);
    const job = { ...request, job: jobKey("1") };
    const attached = (run: ReturnType<typeof link>) => run.lines.find((line): line is Extract<Link, { t: "attached" }> => !("frame" in line) && line.t === "attached");
    const first = await startRun(home, "keep-1", job);
    await until(() => (text(first.frames()).includes("2\n") ? true : undefined), "output 2");
    first.child.kill("SIGKILL");
    await first.closed;

    // Nobody is linked for longer than the lease (5 s here): a check goes on.
    await sleep(6500);
    expect({ owned: owned(home, "keep-1"), records: records(home) }).toEqual({ owned: true, records: [] });

    // A client that joins and is signalled before it has heard of the job stops nothing, whatever it sent:
    // the box's ack of its three frames shows it took them from a client that had not acknowledged.
    const stray = link(home, "keep-0", true, { acknowledge: false, key: job.job });
    stray.hello(0);
    stray.send({ t: "start", run: job }, 1);
    stray.send({ t: "signal", name: "SIGTERM" }, 2);
    stray.send({ t: "bye" }, 3);
    stray.send({ t: "ack", n: 0 });
    await until(() => stray.lines.find((line) => !("frame" in line) && line.t === "ack" && line.n === 3), "the box to take the stray client's frames");
    stray.child.kill("SIGKILL");
    await stray.closed;

    // The same command again, while the job runs: it joins the job instead of starting another.
    const second = await startRun(home, "keep-2", job);
    expect(await until(() => attached(second), "attached")).toMatchObject({ run: "keep-1", phase: "running" });
    await until(() => (text(second.frames()).includes("3\n") ? true : undefined), "the output its first client saw");
    fs.writeFileSync(path.join(worktree, "go"), "");
    const live = await until(() => second.find("exit"), "the exit frame");
    expect(text(second.frames())).toBe("1\n2\n3\n4\n5\n6\n");
    expect(live.frame.t === "exit" && live.frame.record).toMatchObject({ runId: "keep-1", outcome: "exited", exitCode: 0 });
    expect(second.find("result")).toBeDefined();
    expect(fs.readFileSync(path.join(worktree, "out.txt"), "utf8")).toBe("done\n");

    // That client detaches (SIGTERM on the laptop) before it says bye: the owner leaves, the result waits on disk.
    second.send({ t: "detach" }, 2);
    await second.closed;
    await until(() => (owned(home, "keep-1") ? undefined : true), "the owner to leave");

    const third = await startRun(home, "keep-3", job);
    const exit = await until(() => third.find("exit"), "the exit frame");
    expect(attached(third)).toMatchObject({ run: "keep-1", phase: "finished" });
    expect(text(third.frames())).toBe("1\n2\n3\n4\n5\n6\n");
    expect(exit.frame.t === "exit" && exit.frame.record).toMatchObject({ runId: "keep-1", outcome: "exited", exitCode: 0 });
    expect(third.find("result")).toEqual(second.find("result"));
    third.send({ t: "bye" }, 2);
    await third.closed;
    // Two clients that acknowledged it lost their links (the first, and the one that joined unheard and acknowledged later):
    // either may come back for the exit, so the job waits for them, OWED_MS from this collection.
    const kept = JSON.parse(read(home, ".vibestack/runs/keep-1/job.json")) as JobState;
    expect([runsLeft(home), kept]).toEqual([["keep-1", job.job], expect.objectContaining({ s: "finished", owed: 2, collectedAt: expect.any(Number) as number })]);
    expect(records(home).map((r) => r.runId)).toEqual(["keep-1"]);

    // Once a client took the exit, the same command runs anew at once: a retry is a new client, and must not be served
    // that result again. The old job stays for the clients owed it, by its id, until that wait is over.
    const fourth = await startRun(home, "keep-4", job);
    await until(() => (text(fourth.frames()).includes("3\n") ? true : undefined), "the new run to reach its gate");
    fs.writeFileSync(path.join(worktree, "go"), "");
    await until(() => fourth.find("exit"), "the new run's exit frame");
    expect([attached(fourth), runsLeft(home).includes("keep-1"), records(home).map((r) => r.runId)]).toEqual([undefined, true, ["keep-1", "keep-4"]]);
    fourth.send({ t: "bye" }, 2);
    await fourth.closed;
    write(home, ".vibestack/runs/keep-1/job.json", JSON.stringify({ ...kept, collectedAt: Date.now() - OWED_MS - 1000 }));
    const fifth = await startRun(home, "keep-5", job);
    await until(() => (text(fifth.frames()).includes("3\n") ? true : undefined), "the fifth run to reach its gate");
    fs.writeFileSync(path.join(worktree, "go"), "");
    await until(() => fifth.find("exit"), "the fifth run's exit frame");
    expect([attached(fifth), runsLeft(home).includes("keep-1")]).toEqual([undefined, false]);
    fifth.send({ t: "bye" }, 2);
    await fifth.closed;
  }, 300_000);

  it("runs a check anew for the same command once a client that acknowledged its exit lost its link before its bye, and once it finished more than an hour ago with no client taking it", async () => {
    const { home, request, worktree } = boxFor(`echo run; ${GATE}`);
    const job = { ...request, job: jobKey("7") };
    const attached = (run: ReturnType<typeof link>) => run.lines.find((line): line is Extract<Link, { t: "attached" }> => !("frame" in line) && line.t === "attached");
    const gateThen = async (run: ReturnType<typeof link>) => {
      await until(() => (text(run.frames()).includes("run\n") || run.find("exit") ? true : undefined), "the run to reach its gate");
      fs.writeFileSync(path.join(worktree, "go"), "");
      return until(() => run.find("exit"), "the exit frame");
    };

    const first = await startRun(home, "took-1", job);
    await gateThen(first);
    await until(() => (JSON.parse(read(home, ".vibestack/runs/took-1/job.json")) as JobState).s === "finished" || undefined, "the job to finish");
    await sleep(500);
    first.child.kill("SIGKILL");
    await first.closed;
    const second = await startRun(home, "took-2", job);
    await gateThen(second);
    expect(attached(second)).toBeUndefined();

    second.send({ t: "detach" }, 2);
    await second.closed;
    await until(() => (owned(home, "took-2") ? undefined : true), "the owner to leave");
    const left = JSON.parse(read(home, ".vibestack/runs/took-2/job.json")) as Extract<JobState, { s: "finished" }>;
    write(home, ".vibestack/runs/took-2/job.json", JSON.stringify({ ...left, at: Date.now() - JOIN_FINISHED_MS - 1000 }));
    const third = await startRun(home, "took-3", job);
    await gateThen(third);
    expect(attached(third)).toBeUndefined();
    third.send({ t: "bye" }, 2);
    await third.closed;
  }, 300_000);

  it("stops a dev server whose client went silent for its orphan window, and forgets it", async () => {
    const { home, request, worktree } = boxFor("echo started; sleep 20; touch late");
    const lifetime: Lifetime = { kind: "service", orphanMs: 2000 };
    const first = await startRun(home, "silent-1", { ...request, needs: { ...request.needs, watch: true, lifetime } });
    await until(() => (text(first.frames()).includes("started") ? true : undefined), "the command to start");
    first.child.kill("SIGKILL");
    const record = await until(() => records(home).find((r) => r.runId === "silent-1"), "the cancelled record");
    expect(record.outcome).toBe("cancelled");
    await until(() => (runsLeft(home).length === 0 ? true : undefined), "the owner to exit");
    expect(fs.existsSync(path.join(worktree, "late"))).toBe(false);
    // A client that comes back for it is told why it is gone.
    const again = link(home, "silent-1", false);
    again.hello(0);
    await again.closed;
    expect(again.lines).toEqual([{ t: "gone", why: "stopped", detail: "no client for 0 h; stopping it (remote.detachHours in vibestack.json)" }]);
  }, 300_000);

  it("replaces an abandoned check by the same command in the same directory on other files and says so, leaves it for another command or directory on its own files and for another command on other files, which it is told of, and runs a replaced, cancelled or moved check anew when it is asked for again", async () => {
    const { dir, home, bare, request } = boxFor("true", [], { "sub/a.txt": "sub\n" });
    const pushed = (branch: string) => {
      execFileSync("git", ["push", "-q", bare, `HEAD:refs/heads/${branch}`], { cwd: dir });
      return { state: git(dir, "rev-parse", "HEAD"), tree: git(dir, "rev-parse", "HEAD^{tree}") };
    };
    git(dir, "commit", "-q", "--allow-empty", "-m", "the same files, committed");
    const recommitted = pushed("same");
    write(dir, "a.txt", "b\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "next");
    const next = pushed("next");
    // Prints the file it checks, then waits for the gate unless told to be quick.
    const check = { ...request, script: "check", argv: ["sh", "-c", `cat a.txt; [ -n "$QUICK" ] || { ${GATE}; }`] };
    const quick = async (runId: string, changed: Partial<RunRequest>) => {
      const run = await startRun(home, runId, { ...check, env: { QUICK: "1" }, ...changed });
      await until(() => run.find("exit"), `the exit of ${runId}`);
      run.send({ t: "bye" }, 2);
      await run.closed;
      return { out: text(run.frames()), said: text(run.frames(), "err"), joined: run.lines.some((line) => !("frame" in line) && line.t === "attached") };
    };
    const abandoned = async (runId: string) => {
      const run = await startRun(home, runId, { ...check, job: jobKey("2") });
      await until(() => (text(run.frames()).includes("a\n") ? true : undefined), `${runId} to start`);
      run.child.kill("SIGKILL");
      await run.closed;
    };
    await abandoned("old-1");

    // On its own files, after a commit of them: the same command, another directory, another command. None of them ends it.
    const others = [
      await quick("same-1", { ...recommitted, job: jobKey("3") }),
      await quick("sub-1", { ...recommitted, cwd: "sub", job: jobKey("4") }),
      await quick("other-1", { ...recommitted, argv: ["sh", "-c", "echo other"], job: jobKey("5") }),
    ];
    expect(others.map((run) => [run.out, /(?:replaced|stopped) run/.test(run.said)])).toEqual([["a\n", false], ["sub\n", false], ["other\n", false]]);
    expect({ owned: owned(home, "old-1"), ended: records(home).map((r) => r.runId) }).toEqual({ owned: true, ended: ["same-1", "sub-1", "other-1"] });

    const newer = await quick("new-1", { ...next, job: jobKey("6") });
    expect(newer).toMatchObject({ out: "b\n", joined: false });
    expect(newer.said).toMatch(/\[remote\] replaced run old-1 \(started \d+m ago\)/);
    await until(() => (runsLeft(home).length === 0 ? true : undefined), "the replaced check to be forgotten");

    // Back on the older files the command runs anew instead of reporting the run that was replaced, and again after a cancel.
    await abandoned("old-2");
    expect(JSON.parse(execFileSync(process.execPath, [BOX, "cancel", "old-2"], { env: { ...process.env, HOME: home }, encoding: "utf8" }))).toEqual({ stopped: true });
    await until(() => (runsLeft(home).length === 0 ? true : undefined), "the cancelled check to be forgotten");
    expect(await quick("old-3", { job: jobKey("2") })).toMatchObject({ out: "a\n", joined: false });

    // Another command that moves the worktree to other files leaves a check nobody follows running, and tells it so: its verdict
    // is about a mix of files, so no start joins it, and the same command, whatever the files, runs anew and replaces it.
    await abandoned("old-4");
    const mover = await quick("mover-1", { ...next, argv: ["sh", "-c", "echo other"], job: jobKey("5") });
    expect([mover.out, mover.joined, /(?:replaced|stopped) run/.test(mover.said), owned(home, "old-4")]).toEqual(["other\n", false, false, true]);
    const back = link(home, "old-4", false);
    back.hello(0);
    await until(() => (text(back.frames(), "err").includes("[remote] another command moved this worktree to other files on the box: this run goes on, on a mix of both") ? true : undefined), "the check to say it was moved");
    back.child.kill("SIGKILL");
    await back.closed;
    const old5 = await quick("old-5", { job: jobKey("2") });
    expect([old5.out, old5.joined, old5.said]).toEqual(["a\n", false, expect.stringMatching(/\[remote\] replaced run old-4 \(started \d+m ago\)/)]);
    expect(records(home).map((r) => [r.runId, r.outcome])).toEqual([
      ["same-1", "exited"], ["sub-1", "exited"], ["other-1", "exited"], ["old-1", "cancelled"], ["new-1", "exited"], ["old-2", "cancelled"], ["old-3", "exited"],
      ["mover-1", "exited"], ["old-4", "cancelled"], ["old-5", "exited"],
    ]);
  }, 300_000);

  it("stops a dev server left without a client when its script is started again, and starts the new one only once the old one is gone", async () => {
    const { home, request } = boxFor("true");
    const lifetime: Lifetime = { kind: "service", orphanMs: 3_600_000 };
    const dev = { ...request, script: "dev", needs: { ...request.needs, watch: true, lifetime } };
    // Takes a second to stop, and leaves a file once it has.
    const first = await startRun(home, "dev-1", { ...dev, argv: ["sh", "-c", "trap 'sleep 1; touch stopped; exit 0' TERM; echo up; sleep 60 & wait"], job: jobKey("7") });
    await until(() => (text(first.frames()).includes("up") ? true : undefined), "the dev server to start");
    first.child.kill("SIGKILL");
    await first.closed;

    const second = await startRun(home, "dev-2", { ...dev, argv: ["sh", "-c", "ls stopped; echo up again; sleep 60"], job: jobKey("8") });
    await until(() => (text(second.frames()).includes("up again") ? true : undefined), "the new dev server to start");
    expect(text(second.frames())).toBe("stopped\nup again\n");
    expect(text(second.frames(), "err")).toMatch(/\[remote\] replaced run dev-1 \(started \d+m ago\)/);
    // Its link drops. The bye its client sends first thing on the next link, before any ack there, still stops the server.
    second.child.kill("SIGKILL");
    await second.closed;
    const back = link(home, "dev-2", false, { client: second.client, acknowledge: false });
    back.hello(second.frames().at(-1)!.n);
    back.send({ t: "bye" }, 2);
    await back.closed;
    // Neither is kept: a dev server that ended has no result to collect.
    await until(() => (runsLeft(home).length === 0 ? true : undefined), "both dev servers to be forgotten");
    expect(records(home).map((r) => [r.runId, r.outcome])).toEqual([["dev-1", "cancelled"], ["dev-2", "cancelled"]]);
  }, 300_000);

  it("starts a check at once when the job the box records for its key died and another process has its pid", async () => {
    const { home, request } = boxFor("echo ran");
    const job = jobKey("9");
    const stale: JobState = {
      s: "live", startedAt: Date.now() - 60_000, pid: process.pid, boot: bootId(), phase: "running", linked: false,
      info: { job, key: request.key, cwd: "", script: null, argv: request.argv, tree: request.tree, kind: "result", client: "c0" },
    };
    write(home, ".vibestack/runs/dead-1/job.json", JSON.stringify(stale));
    write(home, `.vibestack/runs/by-job/${job}`, "dead-1");
    const run = await startRun(home, "fresh-1", { ...request, job });
    const exit = await until(() => run.find("exit"), "the exit frame", 50_000);
    expect({ record: exit.frame.t === "exit" && exit.frame.record, out: text(run.frames()), links: run.lines.filter((line) => !("frame" in line) && line.t !== "ack") })
      .toMatchObject({ record: { runId: "fresh-1", outcome: "exited", exitCode: 0 }, out: "ran\n", links: [] });
    run.send({ t: "bye" }, 2);
    await run.closed;
  }, 300_000);

  it("renews the box's stay-on command while a job lives, tells its client when the box cannot keep itself on and when it can again, and stops renewing once the job is over", async () => {
    const { home, request, worktree } = boxFor(`echo started; ${GATE}; echo ended`);
    const ticks = path.join(home, "ticks");
    const failing = path.join(home, "failing");
    const count = () => (fs.existsSync(ticks) ? fs.readFileSync(ticks, "utf8").length : 0);
    const stayOn = { argv: ["sh", "-c", `printf "$BOAT_NO_UPDATE" >> ${ticks}; [ ! -f ${failing} ]`], everyMs: 300, idleMs: 900 };
    const run = await startRun(home, "stay-1", { ...request, stayOn, job: jobKey("a") });
    const told = () => run.frames().flatMap(({ frame }) => (frame.t === "stay-on" ? [frame.by] : []));
    await until(() => (count() >= 3 ? true : undefined), "three renewals");
    expect(told()).toEqual([]);
    fs.writeFileSync(failing, "");
    await until(() => (told().length === 1 ? true : undefined), "the box to say it cannot keep itself on");
    expect(run.find("stay-on")?.frame).toEqual({ t: "stay-on", by: "laptop", why: "exit 1" });
    fs.rmSync(failing);
    await until(() => (told().length === 2 ? true : undefined), "the box to say it keeps itself on again");
    expect(told()).toEqual(["laptop", "self"]);
    await until(() => run.find("synced"), "the worktree");
    fs.writeFileSync(path.join(worktree, "go"), "");
    await until(() => run.find("exit"), "the exit frame");
    run.send({ t: "bye" }, 2);
    await run.closed;
    await until(() => (runsLeft(home).length === 0 ? true : undefined), "the owner to exit");
    const after = count();
    await sleep(1500);
    expect({ renewals: count(), flags: fs.readFileSync(ticks, "utf8").replaceAll("1", "") }).toEqual({ renewals: after, flags: "" });
  }, 300_000);

  it("stops a check at its own timeoutMinutes, counted from the command's start and not while the box was suspended, or once it has written nothing for its own stallMinutes, and says which key lengthens each", async () => {
    const stopped = async (runId: string, script: string, limits: Record<string, number>, setup: string[] = [], meanwhile: (run: ReturnType<typeof link>) => Promise<void> = () => Promise.resolve()) => {
      const { home, request, worktree } = boxFor(script);
      const project = parseRemoteProject({ setup, include: [], node: process.versions.node, timeoutMinutes: 600, commands: { check: limits } }, "vibestack.json: remote", "strict");
      const run = await startRun(home, runId, { ...request, script: "check", needs: requirementsFor([project], "check") });
      await meanwhile(run);
      const exit = await until(() => run.find("exit"), "the exit frame");
      run.send({ t: "bye" }, 2);
      await run.closed;
      await until(() => (runsLeft(home).length === 0 ? true : undefined), "the owner to exit and forget the job");
      return { record: exit.frame.t === "exit" && exit.frame.record, out: text(run.frames()), said: text(run.frames(), "err"), late: fs.existsSync(path.join(worktree, "late")) };
    };
    // The box is suspended for 20 s, its runner and command with it, as a stop and resume that keeps its memory does:
    // that time counts towards neither the ceiling (15 s) nor the command's 10 s of sleeps.
    const suspend = async (run: ReturnType<typeof link>) => {
      await until(() => (text(run.frames()).includes("started") ? true : undefined), "the suspended check to start");
      spawnSync("pkill", ["-STOP", "-f", "suspend-1"]);
      await sleep(20_000);
      spawnSync("pkill", ["-CONT", "-f", "suspend-1"]);
    };
    const [ceiling, stall, prepared, suspended] = await Promise.all([
      stopped("limit-1", "echo started; sleep 60; touch late", { timeoutMinutes: 0.05 }),
      // It writes for longer than its stall window: output is progress.
      stopped("stall-1", "for i in 1 2 3 4 5 6 7 8; do echo $i; sleep 1; done; sleep 60; touch late", { stallMinutes: 0.1 }),
      // Its setup alone takes longer than its timeoutMinutes, which count from the command's start.
      stopped("late-1", "echo ran", { timeoutMinutes: 0.2 }, ["sleep 14"]),
      stopped("suspend-1", "echo started; for i in 1 2 3 4 5 6 7 8 9 10; do sleep 1; done; echo finished # suspend-1", { timeoutMinutes: 0.25 }, [], suspend),
    ]);
    expect(suspended).toMatchObject({ record: { outcome: "exited", exitCode: 0 }, out: "started\nfinished\n" });
    expect(prepared).toMatchObject({ record: { outcome: "exited", exitCode: 0 }, out: "ran\n" });
    expect(ceiling).toMatchObject({ record: { outcome: "cancelled", exitCode: 130 }, late: false });
    expect(ceiling.said).toContain("[remote] timed out after 0 minutes; a longer limit is remote.commands.check.timeoutMinutes, or remote.timeoutMinutes for every command, in vibestack.json");
    expect(stall).toMatchObject({ record: { outcome: "cancelled", exitCode: 130 }, out: "1\n2\n3\n4\n5\n6\n7\n8\n", late: false });
    expect(stall.said).toContain("a longer wait is remote.commands.check.stallMinutes, or remote.stallMinutes for every command, in vibestack.json");
  }, 300_000);

  // CPU time is read from /proc: only a Linux box has it.
  it.runIf(process.platform === "linux")("keeps a check that computes without writing anything for longer than its stallMinutes", async () => {
    const { home, request } = boxFor("end=$(($(date +%s) + 15)); while [ $(date +%s) -lt $end ]; do :; done; echo computed");
    const project = parseRemoteProject({ setup: [], include: [], node: process.versions.node, commands: { check: { stallMinutes: 0.1 } } }, "vibestack.json: remote", "strict");
    const run = await startRun(home, "busy-1", { ...request, script: "check", needs: requirementsFor([project], "check") });
    const exit = await until(() => run.find("exit"), "the exit frame");
    expect({ record: exit.frame.t === "exit" && exit.frame.record, out: text(run.frames()) }).toMatchObject({ record: { outcome: "exited", exitCode: 0 }, out: "computed\n" });
    run.send({ t: "bye" }, 2);
    await run.closed;
  }, 300_000);

  it("reports a command that cannot start as a failed run, and the box stays up", async () => {
    const { home, request } = boxFor("true");
    const first = await startRun(home, "nostart-1", { ...request, argv: ["no-such-program-vsr"] });
    const exit = await until(() => first.find("exit"), "the exit frame");
    expect(exit.frame.t === "exit" && exit.frame.record).toMatchObject({ outcome: "failed", exitCode: 127 });
    first.send({ t: "bye" }, 2);
    await first.closed;
  }, 300_000);

  /** One of the box agent's one-shot commands (`adopt`, `seal`), as the client runs them over ssh. */
  const onBox = (home: string, ...args: string[]): unknown =>
    JSON.parse(execFileSync(process.execPath, [BOX, ...args], { env: { ...process.env, HOME: home }, encoding: "utf8" }));

  it("says after each run what the box holds, seals it only when nothing is still writing, and has a box that woke as a copy of it keep the depot, the repository and the provision record while it drops the other worktree, every run and the saved box's claims on the ledger, also when it was stopped midway", async () => {
    const entry = "simulate-0123456789abcdef01234567.json.zst";
    const { home, bare, request, worktree } = boxFor(`mkdir -p .spec-cache && echo s > .spec-cache/${entry}; ${GATE}`, ["touch setup-ran"]);
    const seal = (key: string) => onBox(home, "seal", "bx-a", "r", key, process.versions.node, home);
    const adopt = (name: string) => onBox(home, "adopt", name, "k2");
    const depot = path.join(home, ".vibestack-depot");
    const refs = () => git(bare, "for-each-ref", "--format=%(refname)", "refs/vs/").split("\n").map((ref) => ref.split("/")[2]);
    expect(onBox(home, "adopt", "bx-a", "k")).toEqual({ from: null, removed: [] });

    const first = await startRun(home, "img-1", request, false);
    await until(() => first.lines.find(isAck), "the box's ack");
    first.send({ t: "ack", n: 0 });
    await until(() => (fs.existsSync(path.join(worktree, ".spec-cache", entry)) ? true : undefined), "the check to write its result");
    expect(seal("k")).toEqual({ facts: null, busy: 1 });
    // Its client never collects it: the result waits on the saved box, and would in a copy.
    first.fallSilent();
    fs.writeFileSync(path.join(worktree, "go"), "");
    const exit = await until(() => first.find("exit"), "the exit frame");
    first.child.kill("SIGKILL");
    await until(() => (owned(home, "img-1") ? undefined : true), "the check's owner to leave");
    const second = await finish(home, "img-2", { ...request, key: "k2", worktree: path.join(home, "wt2"), argv: ["sh", "-c", `test -f .spec-cache/${entry}`] });
    const facts = { setup: expect.stringMatching(/^[0-9a-f]{24}$/) as string, provision: "", node: process.versions.node, specResults: 1, depot };
    expect([exit.frame.t === "exit" && exit.frame.record.facts, second.record]).toEqual([facts, expect.objectContaining({ exitCode: 0, facts })]);
    expect(seal("k2")).toEqual({ busy: 0, facts: second.record!.facts });

    const pack = { sha256: "c".repeat(64), bytes: 9, entries: 1, at: "2026-11-30T00:00:00.000Z" };
    write(depot, "spec/r/ledger.json", JSON.stringify({ imported: { ["d".repeat(64)]: "2026-11-29T00:00:00.000Z" }, published: [pack], fresh: [`.spec-cache/${entry}`], box: "bx-a" }));
    write(depot, "provisioned/r.json", JSON.stringify({ commands: "c", locks: ["l"], tools: [".quint/x", "dpkg 1 2"], at: "2026-11-30T00:00:00.000Z" }));
    expect([fs.readdirSync(path.join(home, ".vibestack", "state")).sort(), runsLeft(home).includes("img-1"), [...new Set(refs())].sort()]).toEqual([["k", "k2"], true, ["k", "k2"]]);

    expect(adopt("bx-b")).toEqual({ from: "bx-a", removed: [worktree] });
    const left = () => ({
      state: fs.readdirSync(path.join(home, ".vibestack", "state")), worktrees: [fs.existsSync(worktree), read(path.join(home, "wt2"), `.spec-cache/${entry}`)],
      runs: runsLeft(home), refs: [...new Set(refs())], pool: fs.readdirSync(path.join(depot, "spec", "r", ".spec-cache")), provisioned: fs.existsSync(path.join(depot, "provisioned", "r.json")),
      ledger: JSON.parse(read(depot, "spec/r/ledger.json")) as Record<string, unknown>,
    });
    const adopted = {
      state: ["k2"], worktrees: [false, "s\n"], runs: [], refs: ["k2"], pool: [entry], provisioned: true,
      ledger: { imported: { ["d".repeat(64)]: "2026-11-29T00:00:00.000Z", [pack.sha256]: expect.stringMatching(/^20/) as string }, published: [], fresh: [], box: "bx-a" },
    };
    expect(left()).toEqual(adopted);
    expect([adopt("bx-b"), seal("k2")]).toEqual([{ from: null, removed: [] }, { busy: 0, facts: { ...second.record!.facts, provision: expect.stringMatching(/^[0-9a-f]{24}$/) as string } }]);

    // Stopped before it recorded its name: what the saved box left is still there, and the next call finishes.
    write(home, ".vibestack/box", "bx-a");
    write(home, "vs/k3/a.txt", "a\n");
    write(home, ".vibestack/state/k3/owned", path.join(home, "vs", "k3"));
    write(home, ".vibestack/runs/old-1/job.json", JSON.stringify({ s: "finished", startedAt: 1, at: 2, exitCode: 0, info: { job: jobKey("9"), key: "k2", cwd: "", script: null, argv: ["true"], tree: request.tree, kind: "result", client: "c" } } satisfies JobState));
    write(home, `.vibestack/runs/by-job/${jobKey("9")}`, "old-1");
    expect([adopt("bx-b"), left(), read(home, ".vibestack/box")]).toEqual([{ from: "bx-a", removed: [path.join(home, "vs", "k3")] }, adopted, "bx-b"]);

    // A box that never recorded a name and holds only its own worktree is no copy: it keeps everything.
    fs.rmSync(path.join(home, ".vibestack", "box"));
    expect([adopt("bx-c"), left(), read(home, ".vibestack/box")]).toEqual([{ from: null, removed: [] }, adopted, "bx-c"]);

    // A copy of an image saved before boxes recorded their names, which then served its own worktree for a while: the
    // other worktree, its runs and the saved box's packs go; this worktree's runs and the results it has yet to publish stay.
    fs.rmSync(path.join(home, ".vibestack", "box"));
    write(home, "vs/k4/a.txt", "a\n");
    write(home, ".vibestack/state/k4/owned", path.join(home, "vs", "k4"));
    const finished = (runId: string, seed: string, key: string) => {
      write(home, `.vibestack/runs/${runId}/job.json`, JSON.stringify({ s: "finished", startedAt: 1, at: 2, exitCode: 0, info: { job: jobKey(seed), key, cwd: "", script: null, argv: ["true"], tree: request.tree, kind: "result", client: "c" } } satisfies JobState));
      write(home, `.vibestack/runs/by-job/${jobKey(seed)}`, runId);
    };
    finished("own-1", "a", "k2");
    finished("old-2", "b", "k4");
    const pack2 = { ...pack, sha256: "e".repeat(64) };
    write(depot, "spec/r/ledger.json", JSON.stringify({ imported: {}, published: [pack2], fresh: [`.spec-cache/${entry}`] }));
    expect([adopt("bx-d"), left(), read(home, ".vibestack/box")]).toEqual([{ from: OLDER_IMAGE, removed: [path.join(home, "vs", "k4")] }, {
      ...adopted, runs: ["own-1", jobKey("a")],
      ledger: { imported: { [pack2.sha256]: expect.stringMatching(/^20/) as string }, published: [], fresh: [`.spec-cache/${entry}`] },
    }, "bx-d"]);

    // On a box boat has stopped, which still answers ssh, neither runs: what they wrote would be gone at the next resume.
    write(home, "bin/boat", `#!/bin/sh\necho '{"sandbox":{"state":"stopped"}}'\n`);
    fs.chmodSync(path.join(home, "bin", "boat"), 0o755);
    const onStopped = (...args: string[]) => spawnSync(process.execPath, [BOX, ...args], { env: { ...process.env, HOME: home, BOAT_ID: "bx-d", PATH: `${path.join(home, "bin")}:${process.env.PATH}` }, encoding: "utf8" });
    expect([onStopped("seal", "bx-d", "r", "k2", process.versions.node, home), onStopped("adopt", "bx-e", "k2")].map(({ status, stdout, stderr }) => ({ status, stdout, stderr })))
      .toEqual([0, 1].map(() => ({ status: 1, stdout: "", stderr: "the box is shutting down: boat reports it stopped\n" })));
    expect(read(home, ".vibestack/box")).toBe("bx-d");
  }, 300_000);

  it("brings outputs back once, and a run's outputs survive the pruning of older runs", async () => {
    const { home, request } = boxFor("true");
    const bare = path.join(home, ".vibestack", "repos", "r.git");
    const finish = async (runId: string, script: string, delivered: string | null) => {
      const run = await startRun(home, runId, { ...request, delivered, argv: ["sh", "-c", script], job: jobKey(runId.replace(/\D/g, "")) });
      await until(() => run.find("exit"), "the exit frame");
      run.send({ t: "bye" }, 2);
      await run.closed;
      const result = run.find("result")?.frame;
      return result?.t === "result" ? result : null;
    };
    const made = await finish("outs-1", "mkdir -p gen && echo x > gen/x.txt", null);
    expect(made).not.toBeNull();
    expect(await finish("outs-2", "true", made!.result)).toBeNull();
    for (let i = 0; i < 25; i++) execFileSync("git", ["update-ref", `refs/vs/k/out/0-${String(i).padStart(2, "0")}`, request.state], { cwd: bare });
    const next = await finish("outs-3", "echo y > gen/y.txt", made!.result);
    expect(next && execFileSync("git", ["diff", "--name-only", next.base, next.result], { cwd: bare, encoding: "utf8" }).trim()).toBe("gen/y.txt");
    const outs = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/vs/k/out/"], { cwd: bare, encoding: "utf8" }).trim().split("\n");
    expect(outs).toHaveLength(20);
    expect(outs).toContain(next!.ref);
  }, 300_000);

  /** Runs `request` to its exit as `runId`, says bye, and returns its record, output, [remote] lines and the files it offers the laptop. */
  async function finish(home: string, runId: string, request: RunRequest, env: NodeJS.ProcessEnv = {}) {
    const run = await startRun(home, runId, { ...request, job: jobKey(digest(runId, 32)) }, true, env);
    const exit = await until(() => run.find("exit"), "the exit frame");
    run.send({ t: "bye" }, 2);
    await run.closed;
    const err = text(run.frames(), "err");
    const result = run.find("result")?.frame;
    return {
      record: exit.frame.t === "exit" ? exit.frame.record : null, out: text(run.frames()), err,
      phases: run.frames().flatMap(({ frame }) => (frame.t === "phase" ? [`${frame.phase}: ${frame.detail}`] : [])),
      warm: err.split("\n").filter((line) => line.startsWith("[remote] warm") || line.includes("shared spec results")),
      result: result?.t === "result" ? result : null,
    };
  }

  it("leaves lazy outputs on the box, says once what stayed and how to pull it, and hands over on a pull only the ones asked for, also of a lazy glob outside outputs, and takes traces that once came back and are lazy now as not on the laptop", async () => {
    const { home, bare, request } = boxFor("true", [], { ".gitignore": "gen/\ncoverage/\n" });
    const needs = { ...request.needs, lazyOutputs: [...request.needs.lazyOutputs, "coverage/**"] };
    const run = (runId: string, script: string, delivered: string | null, own = needs) => finish(home, runId, { ...request, needs: own, delivered, argv: ["sh", "-c", script] });
    const changed = (base: string, result: string) => git(bare, "diff", "--name-only", base, result).split("\n").filter(Boolean);
    const stayed = (err: string) => err.split("\n").filter((line) => line.includes("stayed on the box"));

    const first = await run("lazy-1", "mkdir -p gen/traces/t coverage && echo model > gen/model.ts && echo one > gen/traces/t/1.json && echo two > gen/traces/t/2.json && echo coverage > coverage/report.json", null);
    expect(first.result && changed(first.result.base, first.result.result)).toEqual(["gen/model.ts"]);
    expect(stayed(first.err)).toEqual(["[remote] 3 files (1 kB) matching coverage/**, gen/traces/** stayed on the box; `vsr pull` brings them all back, `vsr pull '<glob>'` the ones it matches"]);

    const second = await run("lazy-2", "true", first.result!.result);
    expect({ result: second.result, stayed: stayed(second.err) }).toEqual({ result: null, stayed: [] });

    const third = await run("lazy-3", "echo three > gen/traces/t/3.json && echo again > gen/model.ts", first.result!.result);
    expect(third.result && changed(third.result.base, third.result.result)).toEqual(["gen/model.ts"]);
    expect(stayed(third.err)).toEqual([expect.stringContaining("[remote] 4 files (1 kB) matching coverage/**, gen/traces/** stayed on the box")]);

    const pull = (...globs: string[]) => {
      const out = JSON.parse(execFileSync(process.execPath, [BOX, "pull", "r", "k"], { env: { ...process.env, HOME: home }, input: JSON.stringify({ globs, needs }), encoding: "utf8" })) as { base?: string; result?: string; ref?: string; files: number };
      return { files: out.files, names: out.base && out.result ? changed(out.base, out.result) : [], ref: out.ref };
    };
    expect(pull("gen/traces/t/1*")).toMatchObject({ files: 1, names: ["gen/traces/t/1.json"] });
    expect(pull("coverage/*")).toMatchObject({ files: 1, names: ["coverage/report.json"] });
    const all = pull();
    expect(all).toMatchObject({ files: 4, names: ["coverage/report.json", "gen/traces/t/1.json", "gen/traces/t/2.json", "gen/traces/t/3.json"] });
    expect(git(bare, "show", `${all.ref}:gen/traces/t/3.json`)).toBe("three");
    expect(pull("gen/model.ts", "a.txt")).toEqual({ files: 0, names: [], ref: undefined });

    const eager = await run("lazy-4", "echo eager > gen/model.ts", third.result!.result, { ...needs, lazyOutputs: ["coverage/**"] });
    expect(eager.result && changed(eager.result.base, eager.result.result)).toEqual(["gen/model.ts", "gen/traces/t/1.json", "gen/traces/t/2.json", "gen/traces/t/3.json"]);
    const lazyAgain = await run("lazy-5", "echo lazy > gen/model.ts", eager.result!.result);
    expect(lazyAgain.result && git(bare, "ls-tree", "-r", "--name-only", lazyAgain.result.base).split("\n").filter((file) => file.startsWith("gen/traces/"))).toEqual([]);

  }, 300_000);

  it("fetches what origin has from origin, with a token it asks its client for, before it asks the laptop for anything, and not again once it holds it", async () => {
    const { dir, home, bare, request } = boxFor("true");
    const origin = path.join(home, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", origin]);
    write(home, ".gitconfig", `[url "${origin}"]\n\tinsteadOf = https://example.test/acme/app\n`);
    const commit = (file: string) => { write(dir, file, file); git(dir, "add", "-A"); git(dir, "commit", "-qm", file); return git(dir, "rev-parse", "HEAD"); };
    const has = (sha: string) => spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: bare }).status === 0;
    // A teammate's commit, which the laptop pulled from origin, then the laptop's own work on top.
    const upstream = commit("theirs.txt");
    git(dir, "push", "-q", origin, "HEAD:refs/heads/main");
    const start = (runId: string, state: string) => startRun(home, runId, {
      ...request, origin: "https://example.test/acme/app", upstream, state, tree: git(dir, "rev-parse", `${state}^{tree}`), job: jobKey(digest(runId, 32)),
    });
    const pushed = (run: Awaited<ReturnType<typeof start>>, state: string, n: number) => {
      git(dir, "push", "-q", bare, `${state}:refs/vs/k/incoming/${n}`);
      run.send({ t: "pushed", state, ref: `refs/vs/k/incoming/${n}` }, n);
    };

    const mine = commit("mine.txt");
    const first = await start("origin-1", mine);
    await until(() => first.find("ask-token"), "the box to ask for a token");
    expect({ asked: first.frames().map((line) => line.frame.t).filter((t) => t === "need" || t === "ask-token"), has: has(upstream) }).toEqual({ asked: ["ask-token"], has: false });
    first.send({ t: "token", token: "t0k" }, 2);
    await until(() => first.find("need"), "the box to ask the laptop for its own commit");
    expect({ upstream: has(upstream), mine: has(mine) }).toEqual({ upstream: true, mine: false });
    pushed(first, mine, 3);
    const exit = await until(() => first.find("exit"), "the exit frame");
    expect(exit.frame.t === "exit" && exit.frame.record.exitCode).toBe(0);
    first.send({ t: "bye" }, 4);
    await first.closed;

    const next = commit("more.txt");
    const second = await start("origin-2", next);
    await until(() => second.find("need"), "the box to ask the laptop for its next commit");
    expect(second.find("ask-token")).toBeUndefined();
    pushed(second, next, 2);
    await until(() => second.find("exit"), "the exit frame");
    second.send({ t: "bye" }, 3);
    await second.closed;

    // An origin that never answers: cancelling the run ends the fetch and whatever it started.
    write(home, ".gitconfig", `[url "ext::sleep 6071"]\n\tinsteadOf = https://example.test/acme/stalled\n[protocol "ext"]\n\tallow = always\n`);
    const ahead = commit("ahead.txt");
    const stalled = await startRun(home, "origin-3", { ...request, origin: "https://example.test/acme/stalled", upstream: ahead, state: ahead, tree: git(dir, "rev-parse", `${ahead}^{tree}`), job: jobKey(digest("origin-3", 32)) });
    await until(() => stalled.find("ask-token"), "the box to ask for a token");
    stalled.send({ t: "token", token: null }, 2);
    const fetching = () => spawnSync("pgrep", ["-f", "sleep 6071"], { encoding: "utf8" }).stdout.trim();
    await until(() => fetching() || undefined, "the fetch to start");
    stalled.send({ t: "signal", name: "SIGINT" }, 3);
    const cancelled = await until(() => stalled.find("exit"), "the cancelled run's exit");
    expect([cancelled.frame.t === "exit" && cancelled.frame.record.outcome, stalled.find("need")]).toEqual(["cancelled", undefined]);
    await until(() => (fetching() ? undefined : true), "the stalled fetch to end");
    stalled.send({ t: "bye" }, 4);
    await stalled.closed;
  }, 300_000);

  const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []);

  it("shares spec results between worktrees of a repository through the box's depot, from a failed run too and from a tool's own cache five directories down, never a test's scratch cache, takes a result a worktree made again, and says so in one line or none", async () => {
    const studio = "tools/vibestack/vibestack/studio";
    const { home, request } = boxFor("true", [], { [`${studio}/package.json`]: "{}\n", ".gitignore": ".spec-cache/\n.cache/\n" });
    const hex = "0123456789abcdef01234567";
    const simulate = `simulate-${hex}.json.zst`;
    const action = `action-${hex}.json.zst`;
    const writes = `mkdir -p .spec-cache/formal apps/old/.spec-cache ${studio}/.spec-cache .cache/selftest/.spec-cache && echo s > .spec-cache/${simulate} && echo a > .spec-cache/formal/${action} && echo o > apps/old/.spec-cache/${action}`
      + ` && echo d > ${studio}/.spec-cache/${action} && echo x > .cache/selftest/.spec-cache/${action} && echo t > .spec-cache/${simulate}.tmp-1 && exit 1`;
    const first = await finish(home, "spec-1", { ...request, argv: ["sh", "-c", writes] });
    expect(first.record).toMatchObject({ exitCode: 1, warm: { seeded: 0, harvested: 4, store: "linked" } });
    const pool = path.join(home, ".vibestack-depot", "spec", "r");
    const slugs = [".spec-cache", ".spec-cache~formal", "apps~old~.spec-cache", "tools~vibestack~vibestack~studio~.spec-cache"];
    const pooled = () => slugs.map((slug) => fs.readdirSync(path.join(pool, slug)));
    expect([pooled(), fs.readdirSync(pool).sort()]).toEqual([[[simulate], [action], [action], [action]], slugs]);

    const again = `test -f .spec-cache/${simulate} && test -f .spec-cache/formal/${action} && test -f ${studio}/.spec-cache/${action} && test ! -e apps && test ! -e .cache && echo recomputed > made && mv made .spec-cache/${simulate}`;
    const second = await finish(home, "spec-2", { ...request, key: "k2", worktree: path.join(home, "wt2"), argv: ["sh", "-c", again] });
    expect(second.record).toMatchObject({ exitCode: 0, warm: { seeded: 3, harvested: 1 } });
    expect([first.warm, second.warm]).toEqual([["[remote] warm: 0 spec results seeded, 4 new"], ["[remote] warm: 3 spec results seeded, 1 new"]]);
    expect([pooled(), read(pool, `.spec-cache/${simulate}`), fs.existsSync(path.join(pool, "ledger.json"))]).toEqual([[[simulate], [action], [action], [action]], "recomputed\n", false]);
    const third = await finish(home, "spec-3", { ...request, key: "k3", worktree: path.join(home, "wt3"), argv: ["true"] });
    expect([third.record?.exitCode, third.warm]).toEqual([0, ["[remote] warm: 3 spec results seeded, 0 new"]]);
    expect((await finish(home, "spec-4", { ...request, key: "k3", worktree: path.join(home, "wt3"), argv: ["true"] })).warm).toEqual([]);
  }, 300_000);

  it("runs only the setup steps a worktree has not run, then provision when its commands, a lockfile or a provision input changed, and start once per boot; says once per boot that provision was up to date, after a stop that dropped the box's ~/.cache too; and names the list that failed", async () => {
    const { home, request, advance, worktree } = boxFor("true", [], { "a.txt": "a\n", "pnpm-lock.yaml": "v1\n", "src/a.ts": "1\n", "tools/vibestack/doctor.ts": "dafny 4.11\n" });
    const log = path.join(home, "log");
    const says = (word: string) => `echo ${word} >> ${log}`;
    const install = `echo "A $(cat pnpm-lock.yaml)" >> ${log}; ! grep -q bad pnpm-lock.yaml`;
    const needs = (setup: string[], provision: string[], start = [says("S")]): Requirements => ({ ...request.needs, setupInputs: ["pnpm-lock.yaml", "src/**"], setup, provision, start });
    const ran: string[] = [];
    let state = request.state;
    const next = async (id: string, setup: string[], provision: string, expected: string[], start?: string[]) => {
      const done = await finish(home, id, { ...request, state, needs: needs(setup, provision.includes(" ") ? [provision] : [says(provision)], start) });
      ran.push(...expected);
      expect({ id, log: lines(log) }).toEqual({ id, log: ran });
      return done;
    };
    const anotherBoot = () => { for (const mark of ["started", "provisioned"]) fs.writeFileSync(path.join(home, ".vibestack", "state", "k", mark), "another boot"); };
    await next("setup-1", [install], "P1", ["A v1", "P1", "S"]);
    await next("setup-2", [install, says("B")], "P2", ["B", "P2"]);
    state = advance({ "src/a.ts": "2\n" });
    await next("setup-3", [install, says("B")], "P2", ["A v1", "B"]);
    state = advance({ "pnpm-lock.yaml": "v2\n" });
    await next("setup-4", [install, says("B")], "P2", ["A v2", "B", "P2"]);
    state = advance({ "tools/vibestack/doctor.ts": "dafny 4.12\n" });
    expect((await next("setup-5", [install, says("B")], "P2", ["P2"])).phases).toEqual([`provision: ${says("P2")}`]);
    anotherBoot();
    expect((await next("setup-6", [install, says("B")], "P2", ["S"])).phases).toEqual(["provision: up to date", `start: ${says("S")}`]);
    expect((await next("setup-7", [install, says("B")], "P2", [])).phases).toEqual([]);
    anotherBoot();
    expect((await next("setup-8", [install, says("B")], "P2", [], [])).phases).toEqual([expect.stringMatching(/^provision: up to date; it does not run again after a restart, so what must .* belongs in remote\.start$/)]);
    expect((await next("setup-9", [install, says("B")], "P2", [], [])).phases).toEqual([]);

    state = advance({ "pnpm-lock.yaml": "bad\n" });
    const failed = await next("setup-10", [install, says("B")], "P2", ["A bad"]);
    expect(failed.record).toMatchObject({ outcome: "failed", exitCode: 1 });
    expect(failed.err).toContain(`[remote] setup failed with exit 1: \`${install}\``);
    state = advance({ "pnpm-lock.yaml": "v2\n" });
    await next("setup-11", [install, says("B")], "P2", ["A v2", "B", "S"]);

    const tools = `${says("T")}; test -f ${home}/network && touch tools-installed`;
    const doctor = `test -f tools-installed && ${says("D")}`;
    const cut = await next("setup-12", [install, says("B"), tools], doctor, ["T"]);
    expect([cut.record?.exitCode, cut.err]).toEqual([1, expect.stringContaining("[remote] setup failed with exit 1")]);
    fs.writeFileSync(path.join(home, "network"), "");
    expect((await next("setup-13", [install, says("B"), tools], doctor, ["T", "D"])).record).toMatchObject({ outcome: "exited", exitCode: 0 });
    expect(fs.existsSync(path.join(worktree, "tools-installed"))).toBe(true);
    const unprovisioned = await next("setup-14", [install, says("B"), tools], "exit 7", []);
    expect([unprovisioned.record?.exitCode, unprovisioned.err]).toEqual([7, expect.stringContaining("[remote] provision failed with exit 7: `exit 7`")]);
    const unstarted = await next("setup-15", [install, says("B"), tools], doctor, [], ["exit 9"]);
    expect([unstarted.record?.exitCode, unstarted.err]).toEqual([9, expect.stringContaining("[remote] start failed with exit 9: `exit 9`")]);

    const dafny = `mkdir -p "\${XDG_CACHE_HOME:-$HOME/.cache}/vibestack/dafny/4.11" && ${says("D")}`;
    await next("setup-16", [install, says("B"), tools], dafny, ["D"]);
    fs.rmSync(path.join(home, ".cache"), { recursive: true, force: true });
    anotherBoot();
    expect((await next("setup-17", [install, says("B"), tools], dafny, ["S"])).phases).toEqual(["provision: up to date", `start: ${says("S")}`]);

    // A step that only installs packages runs again when what it installs changes, not on every edit of a setup input.
    const nodeBin = path.join(home, ".vibestack", `node-${process.versions.node}`, "bin");
    write(nodeBin, "pnpm", `#!/bin/sh\necho "I $*" >> ${log}\n`);
    fs.chmodSync(path.join(nodeBin, "pnpm"), 0o755);
    fs.symlinkSync(process.execPath, path.join(nodeBin, "node"));
    const pnpmInstall = "pnpm --dir . install --frozen-lockfile";
    await next("setup-18", [pnpmInstall, says("B")], dafny, ["I --dir . install --frozen-lockfile", "B"]);
    state = advance({ "src/a.ts": "3\n" });
    await next("setup-19", [pnpmInstall, says("B")], dafny, ["B"]);
    state = advance({ "pnpm-lock.yaml": "v3\n" });
    await next("setup-20", [pnpmInstall, says("B")], dafny, ["I --dir . install --frozen-lockfile", "B", "D"]);
    // With no step after it to answer for the other inputs, the install itself does.
    await next("setup-21", [pnpmInstall], dafny, ["I --dir . install --frozen-lockfile"]);
    state = advance({ "src/a.ts": "4\n" });
    await next("setup-22", [pnpmInstall], dafny, ["I --dir . install --frozen-lockfile"]);
  }, 900_000);

  it("waits for boat to finish restoring a resumed box's disk before it touches the repository or the worktree, and asks on every run, as a resume can keep the boot, once with whether the box is shutting down", async () => {
    const { home, request, worktree } = boxFor("echo ran");
    const tools = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-boat-"));
    dirs.push(tools);
    const restoring = '{"sandbox":{"hydrated":false,"hydration":{"percent":43.5,"phase":"hydrating"}}}';
    write(tools, "boat", `#!/bin/sh\necho "$*" >> "$HOME/boat-calls"\n[ "$1" = info ] || exit 0\nn=$(cat "$HOME/unanswered" 2>/dev/null || echo 0); if [ "$n" -gt 0 ]; then echo $((n - 1)) > "$HOME/unanswered"; exit 1; fi\nif [ -f "$HOME/restored" ]; then echo '{"sandbox":{"hydrated":true,"hydration":null}}'; else echo '${restoring}'; fi\n`);
    fs.chmodSync(path.join(tools, "boat"), 0o755);
    const env = { PATH: `${tools}:${process.env.PATH}` };
    const stayOn = { argv: ["boat", "extend", "self"], everyMs: 60_000, idleMs: 60_000 };
    const asked = () => lines(path.join(home, "boat-calls")).filter((call) => call === "info self --json").length;
    const run = await startRun(home, "restore-1", { ...request, stayOn, job: jobKey("a") }, true, env);
    await until(() => (text(run.frames(), "err").includes("[remote] the box's disk is still restoring (43%); waiting for it") ? true : undefined), "the box to say its disk is restoring");
    await until(() => (asked() >= 2 ? true : undefined), "the box to ask again");
    expect([fs.existsSync(worktree), run.find("synced"), run.find("need")]).toEqual([false, undefined, undefined]);
    fs.writeFileSync(path.join(home, "restored"), "");
    await until(() => run.find("exit"), "the exit frame");
    run.send({ t: "bye" }, 2);
    await run.closed;
    expect(text(run.frames())).toBe("ran\n");
    await until(() => (runsLeft(home).length === 0 ? true : undefined), "the owner to exit");
    // A resume can keep the boot while boat copies the disk in again: the next run asks too, and waits again, even when boat, asked by several runs at once, leaves its first questions unanswered.
    fs.rmSync(path.join(home, "restored"));
    fs.writeFileSync(path.join(home, "unanswered"), "2");
    const again = await startRun(home, "restore-2", { ...request, stayOn, argv: ["sh", "-c", "echo again"], job: jobKey("b") }, true, env);
    await until(() => (text(again.frames(), "err").includes("[remote] the box's disk is still restoring (43%); waiting for it") ? true : undefined), "the box to say its disk is restoring again");
    expect([again.find("synced"), fs.readFileSync(path.join(home, "unanswered"), "utf8").trim()]).toEqual([undefined, "0"]);
    fs.writeFileSync(path.join(home, "restored"), "");
    await until(() => again.find("exit"), "the second exit frame");
    again.send({ t: "bye" }, 2);
    await again.closed;
    expect(text(again.frames())).toBe("again\n");

    // On a sandbox, whether it is shutting down and whether its disk is restored come from one answer of boat's in each process.
    await until(() => (runsLeft(home).length === 0 ? true : undefined), "the second owner to exit");
    const before = asked();
    const third = await startRun(home, "restore-3", { ...request, stayOn, argv: ["sh", "-c", "echo third"], job: jobKey("c") }, true, { ...env, BOAT_ID: "bx_test" });
    await until(() => third.find("exit"), "the third exit frame");
    third.send({ t: "bye" }, 2);
    await third.closed;
    expect([text(third.frames()), asked() - before]).toEqual(["third\n", 2]);
  }, 300_000);

  it.skipIf(!hasXz)("installs the Node a project pins beside the box's, hands commands the depot's stores, and leaves an install command to install", async () => {
    const turbo = JSON.stringify({ remoteCache: { apiUrl: "https://cache.example" } });
    const { home, request, advance } = boxFor("true", [], { "a.txt": "a\n", ".gitignore": ".turbo/\n", "package.json": "{}\n", "pnpm-lock.yaml": "v1\n", "tools/vibestack/turbo.json": turbo });
    write(home, ".config/vibestack/turbo-cache.json", JSON.stringify({ apiUrl: "https://cache.example", writeToken: "write", boxToken: "box" }));
    const env = { PATH: `${fakeToolchain()}:${process.env.PATH}` };
    const log = path.join(home, "log");
    const says = (word: string) => `echo ${word} >> ${log}`;
    const needs: Requirements = { ...request.needs, node: FAKE_NODE, setup: [says("A")], provision: [says("P")], start: [says("S")] };
    const install = { ...request, needs, argv: ["pnpm", "install"] };
    const shows = "node -v; echo $npm_config_store_dir; echo ${TURBO_CACHE_DIR:-unset} $(readlink .turbo/cache); echo $XDG_CACHE_HOME; echo $TURBO_API $TURBO_TOKEN";

    expect((await finish(home, "node-1", install, env)).record).toMatchObject({ exitCode: 0 });
    expect([lines(log), lines(path.join(home, "pnpm-calls")), lines(path.join(home, "curl-calls"))]).toEqual([[], ["-v", "install"], ["none"]]);
    await finish(home, "node-2", install, env);
    expect(lines(log)).toEqual(["A"]);
    const shown = await finish(home, "node-3", { ...request, needs, argv: ["sh", "-c", shows] }, env);
    const depot = path.join(home, ".vibestack-depot");
    expect(shown.out.split("\n")).toEqual([`v${FAKE_NODE}`, path.join(depot, "pnpm-store"), `unset ${path.join(depot, "turbo", "r")}`, path.join(depot, "cache"), "https://cache.example box", ""]);
    expect(lines(log)).toEqual(["A", "P", "S"]);
    const state = advance({ "pnpm-lock.yaml": "v2\n" });
    await finish(home, "node-4", { ...install, state }, env);
    expect(lines(log)).toEqual(["A", "P", "S"]);
    await finish(home, "node-5", { ...request, state, needs }, env);
    expect(lines(log)).toEqual(["A", "P", "S", "A", "P"]);
    expect([lines(path.join(home, "curl-calls")), fs.readdirSync(path.join(home, ".vibestack")).filter((name) => name.includes(".part-"))]).toEqual([["none"], []]);
  }, 600_000);

  async function withServer(handler: http.RequestListener, body: (apiUrl: string) => Promise<void>) {
    const worker = http.createServer(handler);
    await new Promise<void>((resolve) => worker.listen(0, "127.0.0.1", resolve));
    try {
      await body(`http://127.0.0.1:${(worker.address() as { port: number }).port}`);
    } finally {
      worker.closeAllConnections();
      await new Promise((resolve) => worker.close(resolve));
    }
  }

  it("gives a run the box token even beside a write token, and no shared cache at all, said once, when the cache worker refuses it", async () => {
    const tokens = { box: "boxer-".padEnd(48, "b"), write: "writer-".padEnd(48, "w") };
    const asked: string[] = [];
    let accepts = true;
    await withServer((req, res) => {
      asked.push(`${req.method} ${req.url} ${req.headers.authorization}`);
      res.writeHead(accepts ? 200 : 401).end("{}");
    }, async (apiUrl) => {
      const { home, request } = boxFor('echo "token=${TURBO_TOKEN:-none} api=${TURBO_API:-none}"', [], { "turbo.json": JSON.stringify({ remoteCache: { apiUrl } }) });
      write(home, ".config/vibestack/turbo-cache.json", JSON.stringify({ apiUrl, writeToken: tokens.write, boxToken: tokens.box }));
      const runCache = async (runId: string) => {
        const done = await finish(home, runId, { ...request, packs: { apiUrl, token: tokens.box, mode: "rw" } });
        await until(() => (runsLeft(home).length === 0 ? true : undefined), "the owner to exit");
        return { out: done.out, said: done.err.split("\n").filter((line) => line.includes("shared cache")) };
      };
      expect(await runCache("cache-1")).toEqual({ out: `token=${tokens.box} api=${apiUrl}\n`, said: [] });
      const beforeRefused = asked.length;
      accepts = false;
      expect(await runCache("cache-2")).toEqual({ out: "token=none api=none\n", said: [expect.stringMatching(/^\[remote\] the shared cache at .* does not accept this machine's boxToken: this run uses no remote Turbo cache and shares no spec results/)] });
      expect(asked.filter((line) => line.includes("/status"))).toEqual(Array(2).fill(`GET /v8/artifacts/status?slug=vibestack Bearer ${tokens.box}`));
      expect(asked.slice(beforeRefused)).toEqual([`GET /v8/artifacts/status?slug=vibestack Bearer ${tokens.box}`]);
    });
  }, 300_000);

  it("publishes spec results to the shared cache after exit and pulls them into a fresh box before its first run", async () => {
    const stored = new Map<string, Buffer>();
    await withServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const route = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (route === "/v8/artifacts/status") { res.writeHead(200).end("{}"); return; }
        if (route === "/v8/artifacts" && req.method === "POST") {
          const { hashes } = JSON.parse(body.toString("utf8")) as { hashes: string[] };
          res.writeHead(200).end(JSON.stringify(Object.fromEntries(hashes.map((h) => [h, stored.has(h) ? { size: stored.get(h)!.length } : null]))));
          return;
        }
        const hash = route.match(/^\/v8\/artifacts\/([^/]+)$/)?.[1];
        if (!hash) { res.writeHead(404).end(); return; }
        if (req.method === "PUT") { stored.set(hash, body); res.writeHead(200).end("{}"); return; }
        const hit = stored.get(hash);
        if (!hit) { res.writeHead(404).end(); return; }
        res.writeHead(200, { "Content-Length": String(hit.length) }).end(hit);
      });
    }, async (apiUrl) => {
      const token = "boxer-".padEnd(48, "b");
      const entryName = "simulate-0123456789abcdef01234567.json.zst";
      const payload = zstdCompressSync(Buffer.from(`${JSON.stringify({ stage: "simulate", parts: {} })}\n${JSON.stringify({ ok: true })}`)).toString("base64");
      const boxA = boxFor(`mkdir -p .spec-cache && printf '%s' '${payload}' | base64 -d > .spec-cache/${entryName}`);
      const first = await finish(boxA.home, "pack-a", { ...boxA.request, packs: { apiUrl, token, mode: "rw" } }, { BOAT_ID: "box-a" });
      expect(first.record).toMatchObject({ exitCode: 0, warm: { seeded: 0, harvested: 1 } });
      await until(() => (runsLeft(boxA.home).length === 0 ? true : undefined), "box A owner to finish publishing packs");

      const boxB = boxFor(`test -f .spec-cache/${entryName} && echo hit`);
      const second = await finish(boxB.home, "pack-b", { ...boxB.request, packs: { apiUrl, token, mode: "r" } }, { BOAT_ID: "box-b" });
      await until(() => (runsLeft(boxB.home).length === 0 ? true : undefined), "box B owner to exit");
      expect(second.out).toBe("hit\n");
      expect(second.record).toMatchObject({ exitCode: 0, warm: { seeded: 1, pulled: 1 } });
      expect([first.warm, second.warm]).toEqual([["[remote] warm: 0 spec results seeded, 1 new"], [expect.stringMatching(/^\[remote\] warm: 1 spec results seeded, 0 new; pulled 1 pack\(s\) \(.* MB, 1 new results\)$/)]]);
    });
  }, 300_000);

  it("runs none of the user's commands for a client that never acknowledged the run", async () => {
    const { home, request, worktree } = boxFor("touch ran", ["touch setup-ran"]);
    const first = await startRun(home, "gate-1", request, false);
    await until(() => first.find("synced"), "synced");
    first.child.kill("SIGKILL");
    await until(() => (fs.existsSync(path.join(home, ".vibestack", "runs")) && runsLeft(home).length === 0 ? true : undefined), "the owner to give up");
    expect(fs.existsSync(path.join(worktree, "setup-ran"))).toBe(false);
    expect(fs.existsSync(path.join(worktree, "ran"))).toBe(false);
  }, 300_000);

  const POOL = { defaultProvider: "pool", providers: { pool: { kind: "ssh", boxes: [{ name: "b", host: "box.test" }] } }, homeFiles: [] };

  interface LaptopFixtureOptions {
    readonly files: Record<string, string>;
    readonly remote: Record<string, unknown>;
    readonly machine?: Record<string, unknown>;
    readonly box?: string;
    readonly prepared?: boolean;
  }

  function laptopFixture({ files, remote, machine = POOL, box = "b", prepared = true }: LaptopFixtureOptions) {
    const laptop = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-laptop-"));
    const home = fs.mkdtempSync("/tmp/vsb-");
    dirs.push(laptop, home);
    const dir = repo({ "a.txt": "a\n", "vibestack.json": JSON.stringify({ remote: { setup: [], include: [], node: process.versions.node, ...remote } }), ...files });
    write(dir, ".git/vibestack-remote.json", "{}");
    write(laptop, ".config/vibestack/remote.json", JSON.stringify(machine));
    const agent = agentDigest(agentFiles());
    fs.mkdirSync(path.join(home, ".vibestack", "node", "bin"), { recursive: true });
    fs.symlinkSync(process.execPath, path.join(home, ".vibestack", "node", "bin", "node"));
    if (prepared) {
      for (const file of agentFiles()) write(home, path.join(".vibestack", "agent", agent, path.basename(file)), fs.readFileSync(file, "utf8"));
      write(laptop, path.join(".cache", "vibestack", "remote", "box", `${digest(box)}.json`), JSON.stringify({ agent, homeFiles: digest("") }));
    }
    const startCli = (args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = dir) => {
      const child = spawn(process.execPath, [path.join(import.meta.dirname, "..", "cli.ts"), ...args], {
        cwd, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, HOME: laptop, XDG_CONFIG_HOME: "", XDG_CACHE_HOME: "", VIBESTACK_REMOTE: "", VIBESTACK_REMOTE_SIDE: undefined, PATH: `${path.join(laptop, "bin")}:${process.env.PATH}`, ...env },
      });
      const said = { out: "", err: "" };
      child.stdout.on("data", (chunk: Buffer) => { said.out += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { said.err += chunk.toString(); });
      return { child, said, code: new Promise<number | null>((resolve) => child.on("close", resolve)) };
    };
    return { laptop, home, dir, startCli };
  }

  /**
   * A laptop whose repository is enabled for one box, and the real client on it: cli.ts, its `ssh` replaced by a program that
   * runs the box's side on this machine under the box's home. The box is prepared (Node, this agent, and the client's record of
   * both) unless `prepared` is false. `control` is what that ssh does for a control command (`$2` names it), `before` what it does
   * with a command line (`$*`) before running it, and `boxEnv` the variables it runs the box's side with.
   */
  function laptopFor(files: Record<string, string>, { remote = {}, prepared = true, control = "", before = "", boxEnv = "" }: { remote?: Record<string, unknown>; prepared?: boolean; control?: string; before?: string; boxEnv?: string } = {}) {
    const { laptop, home, dir, startCli } = laptopFixture({ files, remote, prepared });
    write(laptop, "bin/ssh", `#!/bin/sh
unset BOAT_ID
BOX="${home}"
while [ $# -gt 0 ]; do
  case "$1" in
    -O) ${control}
      exit 0 ;;
    -o|-p|-i|-L) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
${before}
cd "${home}" && HOME="${home}" ${boxEnv} exec sh -c "$*"
`);
    fs.chmodSync(path.join(laptop, "bin", "ssh"), 0o755);
    /** `vibestack-remote exec vsr <args>` in the repository, as the vsr shim runs it. */
    const vsr = (...args: string[]) => startCli(["exec", "vsr", ...args]);
    const client = (command: string) => vsr("sh", "-c", command);
    /** The box's checkout of the repository, once a run has made it. */
    const boxWorktree = () => path.join(home, "vs", fs.readdirSync(path.join(home, "vs"))[0]!);
    return { laptop, home, dir, vsr, client, boxWorktree };
  }

  /** The id of the run a client said it detached from or attached to. */
  const runOf = (err: string) => /(?:\(run|attached to run) ([\w-]+)/.exec(err)?.[1];

  it("detaches a check when its client gets SIGTERM, exiting 75 with the run's id; the same command run again, after a commit of the same files, gets every line once and the command's own exit code though its files cannot be fetched, and the next run brings them", async () => {
    const { home, dir, client, boxWorktree } = laptopFor({});
    const script = `for i in 1 2 3; do echo $i; done; ${GATE}; for i in 4 5 6; do echo $i; done; mkdir -p gen; echo made > gen/out.txt; exit 7`;

    write(dir, "edit.txt", "not committed yet\n");
    const first = client(script);
    await until(() => (first.said.out.includes("3\n") ? true : undefined), "the check's first lines");
    first.child.kill("SIGTERM");
    expect({ code: await first.code, out: first.said.out }).toEqual({ code: EXIT_UNAVAILABLE, out: "1\n2\n3\n" });
    // The agent commits its work while the check runs: the files are the same, so the run is still this command's.
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "the edit the check runs on");
    const runId = /detached: `sh -c .*` keeps running on the box \(run ([\w-]+)\)\. Run the same command again to pick it up\./.exec(first.said.err)?.[1];
    expect(runId).toBeDefined();
    expect(owned(home, runId!)).toBe(true);

    // The check ends with nobody there, and its files cannot be fetched: the box lost the ref that holds them.
    fs.writeFileSync(path.join(boxWorktree(), "go"), "");
    await until(() => (owned(home, runId!) ? undefined : true), "the check to end and its owner to leave");
    const [bare] = fs.readdirSync(path.join(home, ".vibestack", "repos"));
    const inBare = (...args: string[]) => git(path.join(home, ".vibestack", "repos", bare!), ...args);
    for (const ref of inBare("for-each-ref", "--format=%(refname)", "refs/vs/").split("\n").filter((name) => name.includes("/out/"))) inBare("update-ref", "-d", ref);

    const second = client(script);
    expect({ code: await second.code, out: second.said.out }).toEqual({ code: 7, out: "1\n2\n3\n4\n5\n6\n" });
    expect(second.said.err).toContain(`attached to run ${runId} (finished`);
    expect(second.said.err).toMatch(/the files `sh -c .*` wrote could not be brought back \(.*\); the next run brings them/);
    expect(fs.existsSync(path.join(dir, "gen"))).toBe(false);
    await until(() => (runsLeft(home).length === 0 ? true : undefined), "the collected job to be forgotten");

    const third = client("true");
    expect({ code: await third.code, out: third.said.out }).toEqual({ code: 0, out: "" });
    expect(read(dir, "gen/out.txt")).toBe("made\n");
  }, 300_000);

  it("runs a detached check anew, on this worktree's files, once another command has moved the box's copy to other files, which leaves it running, whether the check still ran or had finished, and never lands that move here as the check's output", async () => {
    const { home, dir, client, boxWorktree } = laptopFor({ "src.txt": "baseline\n" });
    const work = "an hour of uncommitted work\n";
    const check = `echo checking; ${GATE}; echo "checked: $(cat src.txt)"`;
    /** Starts the check and detaches it at its gate, as an agent's tool timeout does; resolves with its run. */
    const detached = async () => {
      const run = client(check);
      await until(() => (run.said.out.includes("checking") ? true : undefined), "the check to start");
      run.child.kill("SIGTERM");
      expect(await run.code).toBe(EXIT_UNAVAILABLE);
      return runOf(run.said.err)!;
    };
    /** Lets the check through its gate, and takes the file that opens it off the box once it has ended. */
    const open = async (ended: Promise<unknown>) => {
      fs.writeFileSync(path.join(boxWorktree(), "go"), "");
      await ended;
      fs.rmSync(path.join(boxWorktree(), "go"), { force: true });
    };
    /** The same check again, as exit 75 says to, let through its gate once it runs, and the file that opened the gate taken off the laptop. */
    const again = async (old: string) => {
      const run = client(check);
      await until(() => (/checking/.test(run.said.out) ? true : undefined), "the check to run again");
      await open(run.code);
      const ended = { code: await run.code, out: run.said.out, pickedUp: run.said.err.includes(`attached to run ${old}`) };
      fs.rmSync(path.join(dir, "go"));
      return ended;
    };
    const fresh = { code: 0, out: `checking\nchecked: ${work}`, pickedUp: false };

    // The agent stashes its work to try another command on the baseline, pops the stash and picks its check up.
    write(dir, "src.txt", work);
    const first = await detached();
    git(dir, "stash");
    const onBaseline = client("cat src.txt");
    expect({ code: await onBaseline.code, out: onBaseline.said.out }).toEqual({ code: 0, out: "baseline\n" });
    expect(onBaseline.said.err).not.toContain(`stopped run ${first}`);
    git(dir, "stash", "pop");
    expect(await again(first)).toEqual(fresh);
    expect([read(dir, "src.txt"), git(dir, "stash", "list")]).toEqual([work, ""]);

    // It tries an edit with another command and reverts it: the check is not about that edit, and the edit does not come back.
    const second = await detached();
    write(dir, "src.txt", "experiment\n");
    const onEdit = client("cat src.txt");
    expect({ code: await onEdit.code, out: onEdit.said.out }).toEqual({ code: 0, out: "experiment\n" });
    write(dir, "src.txt", work);
    expect(await again(second)).toEqual(fresh);
    expect(read(dir, "src.txt")).toBe(work);

    // The check finishes with nobody attached before the agent stashes, runs another command and pops: its result is not collected as this worktree's.
    const third = await detached();
    await open(until(() => (owned(home, third) ? undefined : true), "the check to end with no client"));
    git(dir, "stash");
    const onStash = client("cat src.txt");
    expect({ code: await onStash.code, out: onStash.said.out }).toEqual({ code: 0, out: "baseline\n" });
    git(dir, "stash", "pop");
    expect(await again(third)).toEqual(fresh);
    expect([read(dir, "src.txt"), git(dir, "stash", "list")]).toEqual([work, ""]);
  }, 900_000);

  it("lets a check its client follows go on when another command moves the box's copy to other files, says so, and brings back none of what it then wrote but what it generated, with the next run", async () => {
    const { dir, client, boxWorktree } = laptopFor({ "src.txt": "baseline\n" });
    const work = "uncommitted work\n";
    write(dir, "src.txt", work);
    const check = client(`echo checking; ${GATE}; echo rewritten > src.txt; mkdir -p gen; echo made > gen/out.txt; exit 3`);
    await until(() => (check.said.out.includes("checking") ? true : undefined), "the check to start");
    git(dir, "stash");
    const onBaseline = client("cat src.txt");
    expect({ code: await onBaseline.code, out: onBaseline.said.out, stopped: onBaseline.said.err.includes("stopped run") }).toEqual({ code: 0, out: "baseline\n", stopped: false });
    git(dir, "stash", "pop");
    fs.writeFileSync(path.join(boxWorktree(), "go"), "");

    expect({ code: await check.code, out: check.said.out }).toEqual({ code: 3, out: "checking\n" });
    expect(check.said.err).toContain("[remote] another command moved this worktree to other files on the box");
    expect(check.said.err).toMatch(/\[remote\] the files `sh -c .*` wrote are not brought back: the box ran it on other files than this worktree has/);
    expect([read(dir, "src.txt"), fs.existsSync(path.join(dir, "go")), fs.existsSync(path.join(dir, "gen"))]).toEqual([work, false, false]);

    const next = client("true");
    expect(await next.code).toBe(0);
    expect([read(dir, "src.txt"), read(dir, "gen/out.txt")]).toEqual([work, "made\n"]);
  }, 600_000);

  it("shows a command that joins a run only the newest of what the run wrote before it came, and `vsr attach` all of it, both to the run's end with its exit code", async () => {
    const { client, vsr, boxWorktree } = laptopFor({});
    const script = `seq 1 50; sleep 4; seq 51 1000; ${GATE}; echo end; exit 5`;
    const lines = (from: number) => Array.from({ length: 1001 - from }, (_, i) => `${from + i}\n`).join("");
    const first = client(script);
    await until(() => (first.said.out.endsWith("\n1000\n") ? true : undefined), "the check's output");
    first.child.kill("SIGTERM");
    expect({ code: await first.code, out: first.said.out }).toEqual({ code: EXIT_UNAVAILABLE, out: lines(1) });
    const runId = runOf(first.said.err)!;

    const [joined, whole] = [client(script), vsr("attach", runId)];
    await until(() => (joined.said.out.endsWith("\n1000\n") && whole.said.out.endsWith("\n1000\n") ? true : undefined), "both to be shown the run so far");
    fs.writeFileSync(path.join(boxWorktree(), "go"), "");
    expect([await joined.code, await whole.code]).toEqual([5, 5]);
    const from = Number(joined.said.out.split("\n")[0]);
    expect(from).toBeGreaterThan(50);
    expect([joined.said.out, whole.said.out]).toEqual([`${lines(from)}end\n`, `${lines(1)}end\n`]);
    expect(joined.said.err).toMatch(new RegExp(`attached to run ${runId} \\(running, started \\d+m ago\\); showing the last 400 lines of its output, \`vsr attach ${runId}\` shows all of it`));
    expect(whole.said.err).not.toContain("showing the last");
  }, 600_000);

  it("lets several clients follow one check, a second start that came before the first one's start frame among them, each from its own place in its output: a client's newer link retires only its own older one, only the starter feeds and ends the command's input, a cancel by one of several only takes that one off, and the check is forgotten when the last of those that may come back for it has its exit by its id, while the same command run again after a client took the exit runs anew", async () => {
    const { home, request } = boxFor("cat; echo closed; exit 4");
    const job = { ...request, job: jobKey("c1") };
    const stdin = (data: string): ToBox => ({ t: "stdin", data: Buffer.from(data).toString("base64") });
    const said = (run: ReturnType<typeof link>) => run.lines.filter((line): line is Link => !("frame" in line) && line.t !== "ack");
    const taken = (run: ReturnType<typeof link>, n: number) => until(() => run.lines.find((line) => !("frame" in line) && line.t === "ack" && line.n === n), `the box to take frame ${n}`);
    const shown = (run: ReturnType<typeof link>, out: string, what: string) => until(() => (text(run.frames()) === out ? true : undefined), what);

    // Two starts of the check at once: the second comes while the first has claimed the job and sent no start frame yet, and joins it.
    const joiner = link(home, "multi-1", true, { key: job.job });
    await until(() => (fs.existsSync(path.join(home, ".vibestack", "runs", "by-job", job.job)) ? true : undefined), "the first start to claim the job");
    const starter = await startRun(home, "multi-2", job);
    starter.send(stdin("x\n"), 2);
    await shown(starter, "x\n", "the starter's first line");
    joiner.hello(0);
    joiner.send({ t: "start", run: job }, 1);
    await until(() => joiner.lines.find(isAck), "the box's ack of the joiner");
    joiner.send({ t: "ack", n: 0 });
    await shown(joiner, "x\n", "the joiner to be shown what the starter saw");
    // What the joiner sends as input, and its end of input, are not the command's.
    joiner.send(stdin("not the command's\n"), 2);
    joiner.send({ t: "stdin-end" }, 3);
    await taken(joiner, 3);
    starter.send(stdin("y\n"), 3);
    await Promise.all([shown(starter, "x\ny\n", "the starter's second line"), shown(joiner, "x\ny\n", "the joiner to see it too")]);

    // The starter's client opens a new link: its older one ends, the joiner's stays.
    const seen = starter.frames().at(-1)!.n;
    const starterAgain = link(home, "multi-1", false, { client: starter.client });
    starterAgain.hello(seen);
    await starter.closed;
    // A third client joins and cancels: while others follow the check, that only takes it off.
    const canceller = await startRun(home, "multi-3", job);
    canceller.send({ t: "signal", name: "SIGINT" }, 2);
    await canceller.closed;
    expect(said(canceller).at(-1)).toEqual({ t: "left", followers: 2 });
    // A fourth joins and detaches, as an agent's tool timeout does: it may come back.
    const detacher = await startRun(home, "multi-4", job);
    detacher.send({ t: "detach" }, 2);
    await detacher.closed;

    // The joiner's link drops with no word; the check ends, and the starter's client takes its exit and says so.
    joiner.child.kill("SIGKILL");
    await joiner.closed;
    starterAgain.send(stdin("z\n"), 4);
    starterAgain.send({ t: "stdin-end" }, 5);
    const exit = await until(() => starterAgain.find("exit"), "the exit frame");
    expect([text([...starter.frames(), ...starterAgain.frames()]), exit.frame.t === "exit" && exit.frame.record.exitCode]).toEqual(["x\ny\nz\nclosed\n", 4]);
    starterAgain.send({ t: "bye" }, 6);
    await starterAgain.closed;
    await until(() => (owned(home, "multi-1") ? undefined : true), "the owner to leave");

    // The check waits for the two that may come back. The same command run again after a client took the exit runs anew:
    // a retry is a new client, and a result it is served again may be one it already had.
    const rerun = await startRun(home, "multi-5", job);
    rerun.send({ t: "stdin-end" }, 2);
    const rerunExit = await until(() => rerun.find("exit"), "the rerun's exit frame");
    expect([text(rerun.frames()), rerunExit.frame.t === "exit" && rerunExit.frame.record.exitCode, said(rerun)]).toEqual(["closed\n", 4, []]);
    rerun.send({ t: "bye" }, 3);
    await rerun.closed;
    // The detached one comes back by the run's id, as `vsr attach` does, and gets the exit from the journal.
    const detacherAgain = link(home, "multi-1", false, { client: detacher.client });
    detacherAgain.hello(detacher.frames().at(-1)?.n ?? 0);
    const picked = await until(() => detacherAgain.find("exit"), "the detached client's exit frame");
    expect(picked.frame.t === "exit" && picked.frame.record.exitCode).toBe(4);
    detacherAgain.send({ t: "bye" }, 3);
    await detacherAgain.closed;
    // The joiner comes back by the run's id for the rest and its exit: then it is forgotten.
    const joinerAgain = link(home, "multi-1", false, { client: joiner.client });
    joinerAgain.hello(joiner.frames().at(-1)!.n);
    const late = await until(() => joinerAgain.find("exit"), "the joiner's exit frame");
    expect([text([...joiner.frames(), ...joinerAgain.frames()]), late.frame.t === "exit" && late.frame.record.exitCode]).toEqual(["x\ny\nz\nclosed\n", 4]);
    expect(said(joiner)).toEqual([{ t: "attached", run: "multi-1", startedAt: expect.any(Number) as number, phase: "running", trimmed: false }]);
    joinerAgain.send({ t: "bye" }, 4);
    await joinerAgain.closed;
    await until(() => (runsLeft(home).length === 0 ? true : undefined), "both jobs to be forgotten");
  }, 300_000);

  it("drops a job that waits for its client's files once no client has been there for the lease, and tells the client that comes back for it why", async () => {
    const { dir, home, request } = boxFor("touch ran");
    write(dir, "a.txt", "not on the box\n");
    git(dir, "commit", "-qam", "not pushed");
    const unpushed = { state: git(dir, "rev-parse", "HEAD"), tree: git(dir, "rev-parse", "HEAD^{tree}") };
    const first = await startRun(home, "need-1", { ...request, ...unpushed, job: jobKey("d1") });
    await until(() => first.find("need"), "the box to ask for the files");
    // The box answers each ack the client sends: a second ack from it means it has heard the client confirm the run.
    await until(() => (first.lines.filter(isAck).length >= 2 ? true : undefined), "the box to hear the client confirm the run");
    first.child.kill("SIGKILL");
    await first.closed;
    await until(() => (runsLeft(home).length === 0 ? true : undefined), "the box to drop the job", 60_000);
    const back = link(home, "need-1", false, { client: first.client });
    back.hello(first.frames().at(-1)!.n);
    await back.closed;
    expect(back.lines).toEqual([{ t: "gone", why: "stopped", detail: "stopped before anything ran: it waited 5s for this worktree's files with no client connected" }]);
  }, 300_000);

  it("stops a check that has written nothing for its stallMinutes though the runner wrote about it meanwhile: only the command's own output is its progress", async () => {
    const { dir, home, request, advance, worktree } = boxFor("echo started; sleep 200; touch late");
    const project = parseRemoteProject({ setup: [], include: [], node: process.versions.node, commands: { check: { stallMinutes: 1 } } }, "vibestack.json: remote", "strict");
    const check = await startRun(home, "quiet-1", { ...request, script: "check", needs: requirementsFor([project], "check"), job: jobKey("e1") });
    await until(() => (text(check.frames()).includes("started") ? true : undefined), "the check to start");
    // Half a stall window in, another command moves the worktree to other files: the runner tells the check's client.
    await sleep(30_000);
    const state = advance({ "a.txt": "b\n" });
    await finish(home, "quiet-2", { ...request, state, tree: git(dir, "rev-parse", "HEAD^{tree}"), argv: ["true"] });
    const exit = await until(() => check.find("exit"), "the exit frame", 240_000);
    const record = exit.frame.t === "exit" ? exit.frame.record : null;
    check.send({ t: "bye" }, 2);
    await check.closed;
    const told = text(check.frames(), "err");
    expect(told).toContain("[remote] another command moved this worktree to other files on the box");
    expect(told).toContain("[remote] stopped: nothing written and under 1 s of CPU used in 1 minutes; a longer wait is remote.commands.check.stallMinutes");
    expect({ outcome: record?.outcome, stoppedAtItsWindow: record !== null && record.durationMs < 88_000, late: fs.existsSync(path.join(worktree, "late")) })
      .toEqual({ outcome: "cancelled", stoppedAtItsWindow: true, late: false });
  }, 600_000);

  it("wakes a boat box that answers but is shutting down and runs the command once it is back, reports a box that stays down as unavailable, having run nothing on either, and runs on a VM over ssh that only looks like one", async () => {
    // A boat sandbox whose user lingers, with a boat CLI that cannot say what state the sandbox is in.
    const lingers = (home: string) => {
      write(home, `linger/${os.userInfo().username}`, "");
      write(home, "fakebin/boat", "#!/bin/sh\nexit 1\n");
      fs.chmodSync(path.join(home, "fakebin", "boat"), 0o755);
    };
    const sshEnv = 'VS_LINGER_DIR="$BOX/linger" XDG_RUNTIME_DIR="$BOX/run"';
    const boxEnv = `BOAT_ID=bx_test PATH="$BOX/fakebin:$PATH" ${sshEnv}`;
    const command = 'echo ran; echo once >> "$HOME/ran"';
    // Dropping the connection and asking for the box again brings it back up.
    const woken = laptopFor({}, { boxEnv, control: '[ "$2" != exit ] || { mkdir -p "$BOX/run" && : > "$BOX/run/bus"; }' });
    lingers(woken.home);
    const run = woken.client(command);
    expect({ code: await run.code, out: run.said.out, ran: read(woken.home, "ran") }).toEqual({ code: 0, out: "ran\n", ran: "once\n" });
    expect(run.said.err).toContain("[remote] the box is shutting down: its user services are gone; waking it and starting over");

    const stuck = laptopFor({}, { boxEnv });
    lingers(stuck.home);
    const refused = stuck.client(command);
    expect({ code: await refused.code, out: refused.said.out, ran: fs.existsSync(path.join(stuck.home, "ran")), runs: fs.existsSync(path.join(stuck.home, ".vibestack", "runs")) })
      .toEqual({ code: EXIT_UNAVAILABLE, out: "", ran: false, runs: false });
    expect(refused.said.err).toContain("[remote] no box available: the box is shutting down: its user services are gone");

    // A VM over ssh whose user lingers with no user bus is not shutting down: it runs the command, unscoped.
    const vm = laptopFor({}, { boxEnv: sshEnv });
    lingers(vm.home);
    const plain = vm.client(command);
    expect({ code: await plain.code, out: plain.said.out, ran: read(vm.home, "ran") }).toEqual({ code: 0, out: "ran\n", ran: "once\n" });
  }, 300_000);

  it("prepares a box once when two commands reach it unprepared at the same time, and clears the git index and ref locks a stopped box left", async () => {
    const { home, dir, client, boxWorktree } = laptopFor({}, {
      prepared: false,
      before: 'case "$*" in "bash -s --"*) echo bootstrap >> "$BOX/bootstraps"; cat > /dev/null; sleep 2; echo ok; exit 0 ;; esac',
    });
    const [one, two] = [client("echo one"), client("echo two")];
    expect([await one.code, one.said.out, (await one.code) === 0 ? "" : one.said.err, await two.code, two.said.out, (await two.code) === 0 ? "" : two.said.err]).toEqual([0, "one\n", "", 0, "two\n", ""]);
    expect(read(home, "bootstraps")).toBe("bootstrap\n");
    // A box stopped in the middle of a git reset or a ref update leaves the worktree's index.lock or a ref lock behind: once it is old, the next run clears it.
    const bare = path.join(home, ".vibestack", "repos", fs.readdirSync(path.join(home, ".vibestack", "repos")).find((name) => name.endsWith(".git"))!);
    const locks = [
      path.join(path.resolve(boxWorktree(), read(boxWorktree(), ".git").replace(/^gitdir:\s*/, "").trim()), "index.lock"),
      path.join(bare, "refs", "vs", path.basename(boxWorktree()), "in.lock"),
      path.join(bare, "packed-refs.lock"),
    ];
    for (const lock of locks) {
      fs.writeFileSync(lock, "");
      fs.utimesSync(lock, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    }
    git(dir, "commit", "-q", "--allow-empty", "-m", "moves HEAD, so the box resets its worktree");
    const after = client("echo after");
    expect([await after.code, after.said.out]).toEqual([0, "after\n"]);
  }, 300_000);

  /**
   * A laptop home, a worktree with `remote` in its vibestack.json, and the home of a box named `box` that is
   * already prepared, for the real client: its `ssh` runs the box's side on this machine under the box's home,
   * and answers a connection check only while `boat-state` in the laptop home, if there is one, says running, or
   * always once `zombie` is there, as a sandbox boat stopped does for minutes.
   */
  function laptopWith(remote: Record<string, unknown>, files: Record<string, string> = {}, machine: Record<string, unknown> = POOL, box = "b") {
    const { laptop, home, dir, startCli } = laptopFixture({ files, remote, machine, box });
    const tool = (name: string, body: string) => { write(laptop, `bin/${name}`, `#!/bin/sh\n${body}`); fs.chmodSync(path.join(laptop, "bin", name), 0o755); };
    tool("ssh", `while [ $# -gt 0 ]; do
  case "$1" in
    -O) [ ! -f "$HOME/boat-state" ] || [ -f "$HOME/zombie" ] || grep -q running "$HOME/boat-state"; exit $? ;;
    -o|-p|-i|-L) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
cd "${home}" && HOME="${home}" exec sh -c "$*"
`);
    const cli = async (args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = dir) => {
      const run = startCli(args, { VSR_UPLOAD_HISTORY: "", ...env }, cwd);
      return { code: await run.code, ...run.said };
    };
    return { laptop, home, dir, tool, cli, vsr: (args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = dir) => cli(["exec", "vsr", ...args], env, cwd) };
  }

  it("sets what remote.env sets over the shell's, leaves lazy outputs on the box until vsr pull brings them, never over a file edited here, and asks GitHub for a token only when the box fetches origin", async () => {
    const { laptop, home, dir, tool, vsr } = laptopWith({ env: ["PINNED=from the project", "PASSED", "CI=project", "NODE_OPTIONS=--no-warnings"] }, { ".gitignore": "gen/\n" });
    // The box fetches github.com/acme/app from a repository beside it; this machine only reads the URL and its own record of origin's branch.
    const origin = path.join(home, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", origin]);
    git(dir, "push", "-q", origin, "HEAD:refs/heads/main");
    git(dir, "remote", "add", "origin", "https://github.com/acme/app.git");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    write(home, ".gitconfig", `[url "${origin}"]\n\tinsteadOf = https://github.com/acme/app\n`);
    tool("gh", 'echo "$*" >> "$HOME/gh-calls"\necho t0k\n');
    const here = (file: string) => (fs.existsSync(path.join(dir, file)) ? read(dir, file) : null);

    const first = await vsr(["sh", "-c", 'echo "$PINNED, $PASSED, $CI, $NODE_OPTIONS"; mkdir -p gen/traces; echo model > gen/model.ts; echo trace > gen/traces/t.json'], { PINNED: "from the shell", PASSED: "from the shell", CI: "shell", NODE_OPTIONS: "--trace-warnings" });
    expect({ code: first.code, out: first.out }).toEqual({ code: 0, out: "from the project, from the shell, project, --no-warnings\n" });
    expect(first.err).toContain("1 file (1 kB) matching gen/traces/** stayed on the box; `vsr pull` brings them all back");
    expect({ model: here("gen/model.ts"), trace: here("gen/traces/t.json"), gh: read(laptop, "gh-calls") }).toEqual({ model: "model\n", trace: null, gh: "auth token\n" });

    const pulled = await vsr(["pull", "traces/**"], {}, path.join(dir, "gen"));
    expect({ code: pulled.code, trace: here("gen/traces/t.json") }).toEqual({ code: 0, trace: "trace\n" });

    write(dir, "gen/traces/t.json", "mine\n");
    const second = await vsr(["sh", "-c", "echo newer > gen/traces/t.json; echo other > gen/traces/u.json"]);
    expect(second.err).toContain("2 files (1 kB) matching gen/traces/** stayed on the box");
    const again = await vsr(["pull"]);
    expect(again.err).toMatch(/kept your local edits to gen\/traces\/t\.json; the box's versions are in /);
    expect({ code: again.code, mine: here("gen/traces/t.json"), other: here("gen/traces/u.json"), gh: read(laptop, "gh-calls") }).toEqual({ code: 0, mine: "mine\n", other: "other\n", gh: "auth token\n" });

    const none = await vsr(["pull", "coverage/**"]);
    expect({ code: none.code, err: none.err }).toEqual({ code: 1, err: expect.stringContaining("nothing on the box matches coverage/** among the files it keeps for this worktree") });

    // Other worktrees of the repository hold hundreds of commits the box never saw: a fetch still agrees with it at once
    // on what it holds, instead of offering every one of them first.
    execFileSync("sh", ["-c", "git checkout -q -b elsewhere && for i in $(seq 300); do git commit -q --allow-empty -m \"elsewhere $i\"; done && git checkout -q -"], { cwd: dir });
    await vsr(["sh", "-c", "echo latest > gen/traces/v.json"]);
    expect((await vsr(["pull", "gen/traces/v.json"], { GIT_TRACE_PACKET: path.join(laptop, "packets") })).code).toBe(0);
    expect(read(laptop, "packets").split("\n").filter((line) => / have [0-9a-f]{40}/.test(line)).length).toBeLessThan(40);
  }, 300_000);

  it("answers runs and cancel from what this machine knows when the worktree has no sandbox or a stopped one, resumes one only to attach, and never creates one", async () => {
    const { laptop, dir, tool, cli, vsr } = laptopWith({}, {}, { defaultProvider: "boat", providers: { boat: { kind: "boat" } }, homeFiles: [] }, "bx_test");
    tool("boat", `echo "$*" >> "$HOME/boat-calls"
case "$1" in
  info) printf '{"sandbox":{"id":"bx_test","state":"%s","type":"default","sshEndpoint":"box.test:22"}}\\n' "$(cat "$HOME/boat-state")" ;;
  resume) echo running > "$HOME/boat-state"; echo '{}' ;;
  limits) echo '{}' ;;
esac
`);
    const calls = () => (fs.existsSync(path.join(laptop, "boat-calls")) ? read(laptop, "boat-calls").trim().split("\n").map((line) => line.split(" ")[0]) : []);

    expect(await vsr(["runs"])).toMatchObject({ code: 0, out: "this worktree has no sandbox yet: nothing of it runs or waits on a box\n" });
    expect(await vsr(["cancel"])).toMatchObject({ code: 0, out: "this worktree has no sandbox yet: nothing of it runs or waits on a box; there is nothing to cancel\n" });
    expect(await vsr(["attach"])).toMatchObject({ code: 1, err: expect.stringContaining("this worktree has no sandbox yet") });
    expect(await vsr(["pull"])).toMatchObject({ code: 1, err: expect.stringContaining("this worktree has no sandbox yet") });
    expect(calls()).toEqual([]);

    write(laptop, path.join(".cache", "vibestack", "remote", "boat", `${findWorktree(dir)!.key}.json`), JSON.stringify({ id: "bx_test", worktree: dir, host: "box.test", port: 22, extendedAt: 0, type: "default" }));
    write(laptop, "boat-state", "stopped\n");
    expect(await vsr(["runs"])).toMatchObject({ code: 0, out: "sandbox bx_test is stopped: nothing runs there, and finished runs wait on its disk (`vibestack-remote attach` resumes it and collects the newest)\n" });
    expect(await vsr(["cancel"])).toMatchObject({ code: 0, out: "sandbox bx_test is stopped: nothing runs there, and finished runs wait on its disk; there is nothing to cancel\n" });
    expect((await vsr(["cancel", "--help"])).out).toContain("usage: vibestack-remote <command>");
    expect(calls()).toEqual(["info", "info"]);

    write(laptop, "zombie", "");
    expect(await vsr(["attach"])).toMatchObject({ code: 1, err: expect.stringContaining("the box has no runs for this worktree") });
    expect(calls()).toContain("resume");
    expect(calls()).not.toContain("new");
    expect(await vsr(["runs"])).toMatchObject({ code: 0, out: "no runs on the box for this worktree\n" });

    fs.rmSync(path.join(dir, ".git", "vibestack-remote.json"));
    expect(await cli(["runs"])).toMatchObject({ code: 1, err: expect.stringContaining("remote is not enabled for this repository") });
  }, 300_000);

  it("refuses to upload a large history the box lacks, running nothing, until VSR_UPLOAD_HISTORY=1 asks for it, also to a box that holds the history before it", async () => {
    const { home, dir, vsr } = laptopWith({});
    const commitLarge = (message: string) => {
      for (const name of ["one.bin", "two.bin"]) fs.writeFileSync(path.join(dir, name), randomBytes(26 * 1024 * 1024));
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", message);
    };
    commitLarge("52 MB that no origin holds");

    const refused = await vsr(["sh", "-c", "echo ran"]);
    expect({ code: refused.code, out: refused.out }).toEqual({ code: EXIT_UNAVAILABLE, out: "" });
    expect(refused.err).toMatch(/not uploading 5\d MB to the box, and nothing has run: 5\d MB of history the box lacks, and this repository has no origin the box could fetch it from\. VSR_UPLOAD_HISTORY=1 before the command uploads it over this link instead\./);
    await until(() => (runsLeft(home).length === 0 ? true : undefined), "the refused job to be dropped");
    expect(fs.existsSync(path.join(home, "vs"))).toBe(false);

    expect(await vsr(["sh", "-c", "echo ran"], { VSR_UPLOAD_HISTORY: "1" })).toMatchObject({ code: 0, out: "ran\n" });
    expect(await vsr(["sh", "-c", "echo small"])).toMatchObject({ code: 0, out: "small\n" });

    commitLarge("52 MB more on top of what the box holds");
    const again = await vsr(["sh", "-c", "echo ran"]);
    expect({ code: again.code, out: again.out, refused: /not uploading 5\d MB/.test(again.err) }).toEqual({ code: EXIT_UNAVAILABLE, out: "", refused: true });
    expect(await vsr(["sh", "-c", "echo ran"], { VSR_UPLOAD_HISTORY: "1" })).toMatchObject({ code: 0, out: "ran\n" });

    // Untracked build output is not history: the refusal says where it is and that .gitignore is the remedy.
    fs.mkdirSync(path.join(dir, "artifacts"));
    for (const name of ["one.bin", "two.bin"]) fs.writeFileSync(path.join(dir, "artifacts", name), randomBytes(26 * 1024 * 1024));
    const untracked = await vsr(["sh", "-c", "echo ran"]);
    expect({ code: untracked.code, out: untracked.out }).toEqual({ code: EXIT_UNAVAILABLE, out: "" });
    expect(untracked.err).toMatch(/not uploading \d+ MB to the box, and nothing has run: \d+ MB of this worktree's untracked files, most under artifacts\/: ignore build outputs in \.gitignore\./);
  }, 300_000);

  it("sends only this machine's own commits to a box that fetched a large history from origin, though origin moved past what this machine last fetched, and has the box fetch what origin gained since", async () => {
    const { laptop, home, dir, tool, vsr } = laptopWith({});
    const origin = path.join(home, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    write(home, ".gitconfig", `[url "${origin}"]\n\tinsteadOf = https://github.com/acme/app\n`);
    tool("gh", 'echo "$*" >> "$HOME/gh-calls"\necho t0k\n');
    for (const name of ["one.bin", "two.bin"]) fs.writeFileSync(path.join(dir, name), randomBytes(26 * 1024 * 1024));
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "52 MB that origin holds");
    git(dir, "push", "-q", origin, "HEAD:refs/heads/main");
    git(dir, "remote", "add", "origin", "https://github.com/acme/app.git");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    const teammate = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-teammate-"));
    dirs.push(teammate);
    execFileSync("git", ["clone", "-q", origin, teammate]);
    write(teammate, "theirs.txt", "theirs\n");
    git(teammate, "add", "-A");
    git(teammate, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a commit this machine never fetched");
    git(teammate, "push", "-q", "origin", "HEAD:main");
    write(dir, "mine.txt", "mine\n");

    const ran = await vsr(["sh", "-c", "cat mine.txt"]);
    expect({ code: ran.code, out: ran.out, refused: ran.err.includes("not uploading") }).toEqual({ code: 0, out: "mine\n", refused: false });

    // The teammate pushes again and this machine takes it, which the box has never seen: the box fetches it from origin, and is not sent it early from here.
    write(teammate, "later.txt", "later\n");
    git(teammate, "add", "-A");
    git(teammate, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a commit after the box fetched origin");
    git(teammate, "push", "-q", "origin", "HEAD:main");
    git(dir, "fetch", "-q", origin, "+refs/heads/main:refs/remotes/origin/main");
    git(dir, "merge", "-q", "--ff-only", "origin/main");
    const asked = lines(path.join(laptop, "gh-calls")).length;
    const again = await vsr(["sh", "-c", "cat later.txt"]);
    expect({ code: again.code, out: again.out, asked: lines(path.join(laptop, "gh-calls")).length - asked }).toEqual({ code: 0, out: "later\n", asked: 1 });
  }, 300_000);

  it.runIf(process.platform === "linux")("forwards a watched port immediately and skips short-lived non-watch ports", async () => {
    const { home, request } = boxFor(`${process.execPath} -e "const server = require('node:net').createServer().listen(0, '127.0.0.1', () => console.log('up')); setTimeout(() => server.close(), 2500)"`);
    const check = await startRun(home, "port-1", request);
    await until(() => check.find("exit"), "the check to end");
    expect({ up: text(check.frames()), port: check.find("port") }).toEqual({ up: "up\n", port: undefined });
    check.send({ t: "bye" }, 2);
    await check.closed;
    const dev = await startRun(home, "port-2", { ...request, job: jobKey("2"), needs: { ...request.needs, watch: true, lifetime: { kind: "service", orphanMs: 60_000 } } });
    expect((await until(() => dev.find("port"), "the dev server's port")).frame).toMatchObject({ t: "port", open: true });
    dev.send({ t: "bye" }, 2);
    await dev.closed;
  }, 300_000);
});

describe("jobs", () => {
  const MIN = 60_000;
  const result: Lifetime = { kind: "result", ceilingMs: 1440 * MIN, stallMs: 45 * MIN };
  const service: Lifetime = { kind: "service", orphanMs: 12 * 60 * MIN };
  /**
   * A clock `age` after the job started, its client last heard `silent` ago, its last progress `idle` ago. Unless `more` says
   * otherwise its command started with it, a client is linked, it waits for nothing of a client's and listens on no port.
   */
  const at = (age: number, silent: number, idle: number, confirmed = true, more: Partial<JobClock> = {}): [JobClock, number] =>
    [{ startedAt: 0, commandAt: 0, lastClientAt: age - silent, lastProgressAt: age - idle, confirmed, linked: true, needsClient: false, listening: false, ...more }, age];
  const alone = { linked: false };

  it("stops a job only by its lifetime: unconfirmed, ceiling and stall for checks, client silence for dev servers", () => {
    const rows: [string, Lifetime, [JobClock, number], ReturnType<typeof judge>][] = [
      ["unconfirmed within the lease", result, at(200_000, 200_000, 0, false), { kind: "go" }],
      ["unconfirmed past the lease", result, at(241_000, 0, 0, false), { kind: "stop", reason: "orphaned" }],
      ["unconfirmed dev server past the lease", service, at(241_000, 0, 0, false), { kind: "stop", reason: "orphaned" }],
      ["check whose client is silent for a day", result, at(1000 * MIN, 999 * MIN, 0), { kind: "go" }],
      ["check past its ceiling", result, at(1441 * MIN, 0, 0), { kind: "stop", reason: "ceiling" }],
      ["check past its ceiling and stalled", result, at(1441 * MIN, 0, 50 * MIN), { kind: "stop", reason: "ceiling" }],
      ["check with no progress for the stall window", result, at(100 * MIN, 0, 46 * MIN), { kind: "stop", reason: "stalled" }],
      ["check with progress just inside the stall window", result, at(100 * MIN, 0, 44 * MIN), { kind: "go" }],
      ["dev server with a silent client inside its window", service, at(700 * MIN, 600 * MIN, 600 * MIN), { kind: "go" }],
      ["dev server with a silent client past its window", service, at(800 * MIN, 721 * MIN, 0), { kind: "stop", reason: "orphaned" }],
      ["dev server running for days with a client", service, at(5000 * MIN, 0, 5000 * MIN), { kind: "go" }],
    ];
    expect(rows.map(([name, lifetime, [clock, now]]) => [name, judge(clock, lifetime, now)])).toEqual(rows.map(([name, , , verdict]) => [name, verdict]));
  });

  it("counts a check's ceiling from its command's start, bounds its preparation apart, gives a job that waits for a client's files the lease, and a server nobody can reach ten idle minutes", () => {
    const quick: Lifetime = { kind: "result", ceilingMs: 5 * MIN, stallMs: 45 * MIN };
    const rows: [string, Lifetime, [JobClock, number], ReturnType<typeof judge>][] = [
      ["check whose command started late, inside its ceiling from then", result, at(1500 * MIN, 0, 0, true, { commandAt: 100 * MIN }), { kind: "go" }],
      ["check whose command started late, past its ceiling from then", result, at(1541 * MIN, 0, 0, true, { commandAt: 100 * MIN }), { kind: "stop", reason: "ceiling" }],
      ["check still preparing for longer than its own ceiling", quick, at(60 * MIN, 0, 0, true, { commandAt: null }), { kind: "go" }],
      ["check still preparing past the bound on preparing", quick, at(PREPARE_MS + MIN, 0, 0, true, { commandAt: null }), { kind: "stop", reason: "preparing" }],
      ["check whose setup did nothing for the stall window", result, at(100 * MIN, 0, 46 * MIN, true, { commandAt: null }), { kind: "stop", reason: "stalled" }],
      ["job waiting for its files with no client, inside the lease", result, at(100 * MIN, 200_000, 0, true, { commandAt: null, needsClient: true, ...alone }), { kind: "go" }],
      ["job waiting for its files with no client, past the lease", result, at(100 * MIN, 241_000, 0, true, { commandAt: null, needsClient: true, ...alone }), { kind: "stop", reason: "unclaimed" }],
      ["dev server waiting for its files with no client, past the lease", service, at(100 * MIN, 241_000, 0, true, { commandAt: null, needsClient: true, ...alone }), { kind: "stop", reason: "unclaimed" }],
      ["job waiting for its files from a linked client, however slow", result, at(100 * MIN, 0, 0, true, { commandAt: null, needsClient: true }), { kind: "go" }],
      ["check with no client that waits for nothing of one", result, at(100 * MIN, 99 * MIN, 0, true, alone), { kind: "go" }],
      ["check that listens with no client, idle past ten minutes", result, at(100 * MIN, 50 * MIN, 11 * MIN, true, { listening: true, ...alone }), { kind: "stop", reason: "listening" }],
      ["check that listens with no client and works", result, at(100 * MIN, 50 * MIN, 9 * MIN, true, { listening: true, ...alone }), { kind: "go" }],
      ["check that listens, idle, with a client linked", result, at(100 * MIN, 0, 11 * MIN, true, { listening: true }), { kind: "go" }],
      ["check that listens on nothing, idle, with no client", result, at(100 * MIN, 50 * MIN, 11 * MIN, true, alone), { kind: "go" }],
      ["check that listens with no client, past a stall window shorter than ten minutes", { ...result, stallMs: 5 * MIN }, at(100 * MIN, 50 * MIN, 6 * MIN, true, { listening: true, ...alone }), { kind: "stop", reason: "stalled" }],
      ["dev server that listens, its client silent inside its window", service, at(700 * MIN, 600 * MIN, 600 * MIN, true, { listening: true, ...alone }), { kind: "go" }],
    ];
    expect(rows.map(([name, lifetime, [clock, now]]) => [name, judge(clock, lifetime, now)])).toEqual(rows.map(([name, , , verdict]) => [name, verdict]));
    expect([45 * MIN, 6000, 7 * 24 * 60 * MIN].map(stallCpuMs)).toEqual([54_000, 1000, 12_096_000]);
  });

  it("keeps every frame but output in its journal, and the first and newest output past its limit, across a reopen", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-journal-"));
    dirs.push(dir);
    const journal = openJournal(dir, 8192);
    const out = (i: number): FromBox => ({ t: "out", data: Buffer.from(`line ${String(i).padStart(3, "0")} ${"x".repeat(80)}\n`).toString("base64") });
    journal.append({ t: "phase", phase: "setup", detail: "install" });
    for (let i = 0; i < 200; i++) {
      journal.append(out(i));
      if (i === 100) journal.append({ t: "synced", state: "a".repeat(40) });
    }
    expect(journal.append({ t: "exit", record: { exitCode: 0 } as RunRecord })).toBe(203);
    journal.close();
    const read = openJournal(dir, 8192);
    const entries = [...read.read(0)];
    const frames = entries.map(({ line }) => decodeFromBox(line) as Numbered<FromBox>);
    const lines = frames.flatMap(({ frame }) => (frame.t === "out" ? [Buffer.from(frame.data, "base64").toString().slice(0, 8)] : []));
    expect(frames.filter(({ frame }) => frame.t !== "out").map(({ n, frame }) => [n, frame.t])).toEqual([[1, "phase"], [103, "synced"], [203, "exit"]]);
    expect(lines.slice(0, 2)).toEqual(["line 000", "line 001"]);
    expect(lines.at(-1)).toBe("line 199");
    expect(lines).not.toContain("line 120");
    expect(entries.map(({ n }) => n)).toEqual([...entries.map(({ n }) => n)].sort((a, b) => a - b));
    expect(entries.reduce((sum, { line }, i) => sum + (frames[i]!.frame.t === "out" ? Buffer.byteLength(line) : 0), 0)).toBeLessThanOrEqual(8192);
    expect([...read.read(150)].every(({ n }) => n > 150)).toBe(true);
    const tail = [...read.read(0, 3)].map(({ line }) => decodeFromBox(line) as Numbered<FromBox>);
    expect(tail.flatMap(({ frame }) => (frame.t === "out" ? [Buffer.from(frame.data, "base64").toString().slice(0, 8)] : []))).toEqual(["line 197", "line 198", "line 199"]);
    expect(read.append({ t: "fatal", message: "after" })).toBe(204);
    read.close();
  });

  it("replaces a job by the start of the same check on other files, or of the same dev server script, in one worktree and directory", () => {
    const check: Replacing = { key: "k", cwd: "", script: "check", argv: ["pnpm", "check"], tree: "a".repeat(40), kind: "result" };
    const dev: Replacing = { ...check, script: "dev", argv: ["pnpm", "dev"], kind: "service" };
    const edited = "b".repeat(40);
    const rows: [string, Replacing, Replacing, boolean][] = [
      ["the same check on other files", { ...check, tree: edited }, check, true],
      ["the same check on the same files", check, check, false],
      ["a check in another worktree", { ...check, key: "other", tree: edited }, check, false],
      ["a check in another directory", { ...check, cwd: "packages/b", tree: edited }, check, false],
      ["another command of the same tool", { ...check, script: "quint", argv: ["npx", "quint", "typecheck", "x.qnt"], tree: edited }, { ...check, script: "quint", argv: ["npx", "quint", "verify", "big.qnt"] }, false],
      ["a check and a dev server", { ...check, tree: edited }, { ...check, kind: "service" }, false],
      ["the same dev server, whatever its files", dev, dev, true],
      ["the same dev server script with other arguments", { ...dev, argv: ["pnpm", "dev", "--host"], tree: edited }, dev, true],
      ["a dev server in another directory", { ...dev, cwd: "apps/web" }, dev, false],
      ["another dev server script", { ...dev, script: "storybook", argv: ["pnpm", "storybook"] }, dev, false],
      ["a watched command with no script name and other arguments", { ...dev, script: null, argv: ["serve", "a"] }, { ...dev, script: null, argv: ["serve", "b"] }, false],
    ];
    expect(rows.map(([name, next, job]) => [name, replaces(next, job)])).toEqual(rows.map(([name, , , replaced]) => [name, replaced]));
  });

  it("renews a stay-on command while its job lives and once more when it ends, keeps trying through a renewal that fails or hangs, and reports when that starts and stops", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-stayon-"));
    dirs.push(dir);
    const wait = async (done: () => boolean, what: string) => {
      for (const deadline = Date.now() + 120_000; !done();) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    /** A stay-on command that counts its runs in `ticks`, fails while `failing` exists and hangs while `hanging` does. */
    const renewal = (name: string) => {
      const file = (kind: string) => path.join(dir, `${name}-${kind}`);
      const said: string[] = [];
      let end: () => void = () => undefined;
      const ended = new Promise<void>((resolve) => { end = resolve; });
      const argv = ["sh", "-c", `printf "$BOAT_NO_UPDATE" >> ${file("ticks")}; [ ! -f ${file("hanging")} ] || exec sleep 600; [ ! -f ${file("failing")} ]`];
      const count = () => (fs.existsSync(file("ticks")) ? fs.readFileSync(file("ticks"), "utf8").length : 0);
      return { argv, said, end: () => end(), ended, count, file, report: (by: string, why: string) => { said.push(`${by} ${why}`.trim()); } };
    };

    const failing = renewal("failing");
    const whenFailingOver = keepOn({ argv: failing.argv, everyMs: 100, idleMs: 300 }, failing.ended, failing.report);
    await wait(() => failing.count() >= 3, "three renewals");
    expect(failing.said).toEqual([]);
    fs.writeFileSync(failing.file("failing"), "");
    await wait(() => failing.said.length === 1, "the failure to be reported");
    const failed = failing.count();
    await wait(() => failing.count() >= failed + 3, "renewals to go on while they fail");
    fs.rmSync(failing.file("failing"));
    await wait(() => failing.said.length === 2, "the recovery to be reported");
    expect(failing.said).toEqual(["laptop exit 1", "self"]);
    failing.end();
    await whenFailingOver;
    expect(fs.readFileSync(failing.file("ticks"), "utf8")).toMatch(/^1+$/);

    // A renewal that never answers is stopped and tried again: the loop outlives it.
    const hanging = renewal("hanging");
    fs.writeFileSync(hanging.file("hanging"), "");
    const whenHangingOver = keepOn({ argv: hanging.argv, everyMs: 100, idleMs: 300 }, hanging.ended, hanging.report, 1000);
    await wait(() => hanging.count() >= 3, "three renewals though each one hangs");
    expect(hanging.said[0]).toBe("laptop no answer in 1 s");
    fs.rmSync(hanging.file("hanging"));
    await wait(() => hanging.said.at(-1) === "self", "the recovery to be reported");
    hanging.end();
    await whenHangingOver;

    // With the next renewal ten minutes away, the one more at the end is the only one after the first.
    const last = renewal("last");
    const whenLastOver = keepOn({ argv: last.argv, everyMs: 600_000, idleMs: 1_800_000 }, last.ended, last.report);
    await wait(() => last.count() === 1, "the first renewal");
    await new Promise((resolve) => setTimeout(resolve, 300));
    last.end();
    await whenLastOver;
    expect({ renewals: last.count(), said: last.said }).toEqual({ renewals: 2, said: [] });
  }, 300_000);
});

describe("lock", () => {
  it("lets one process at a time past a lock whose holder died, however many take it over at once", async () => {
    const dead = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolve) => dead.on("close", resolve));
    for (let round = 0; round < 4; round++) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-lock-"));
      dirs.push(dir);
      const lock = path.join(dir, "lock");
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, "pid"), String(dead.pid));
      const inside = JSON.stringify(path.join(dir, "inside"));
      const body = `import fs from "node:fs"; import { withLock } from ${JSON.stringify(path.join(import.meta.dirname, "..", "lock.ts"))};
        await withLock(${JSON.stringify(lock)}, async () => { fs.writeFileSync(${inside}, "", { flag: "wx" }); await new Promise((r) => setTimeout(r, 30)); fs.rmSync(${inside}); });`;
      const codes = await Promise.all(Array.from({ length: 8 }, () => new Promise<number | null>((resolve) => {
        spawn(process.execPath, ["--input-type=module", "-e", body], { stdio: "ignore" }).on("close", resolve);
      })));
      expect({ round, codes }).toEqual({ round, codes: Array(8).fill(0) });
      expect(fs.readdirSync(dir)).toEqual([]);
    }
  }, 60_000);

  it("never takes over a live holder's lock, however long it holds it or its holder waited for it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-lock-"));
    dirs.push(dir);
    const log = path.join(dir, "log");
    const holder = (name: string, ms: number) => spawn(process.execPath, ["--input-type=module", "-e",
      `import fs from "node:fs"; import { withLock } from ${JSON.stringify(path.join(import.meta.dirname, "..", "lock.ts"))};
      await withLock(${JSON.stringify(path.join(dir, "lock"))}, async () => { fs.appendFileSync(${JSON.stringify(log)}, "${name} in\\n"); await new Promise((r) => setTimeout(r, ${ms})); fs.appendFileSync(${JSON.stringify(log)}, "${name} out\\n"); }, 200);`,
    ], { stdio: "ignore" });
    const closed = (child: ReturnType<typeof spawn>) => new Promise((resolve) => child.on("close", resolve));
    const first = holder("a", 2000);
    for (let waited = 0; !fs.existsSync(log) && waited < 60_000; waited += 25) await new Promise((resolve) => setTimeout(resolve, 25));
    // Two wait for longer than the stale time: the one that takes the lock next holds it as taken now, not as old as its wait.
    await Promise.all([closed(first), closed(holder("b", 600)), closed(holder("c", 600))]);
    expect(fs.readFileSync(log, "utf8")).toMatch(/^a in\na out\n(?:b in\nb out\nc in\nc out|c in\nc out\nb in\nb out)\n$/);
  }, 90_000);

  it("never takes over a live holder's lock that looks old because the machine was suspended, while its holder touches it again", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-lock-"));
    dirs.push(dir);
    const lock = path.join(dir, "lock");
    const holder = spawn(process.execPath, ["--input-type=module", "-e",
      `import fs from "node:fs"; import { withLock } from ${JSON.stringify(path.join(import.meta.dirname, "..", "lock.ts"))};
      await withLock(${JSON.stringify(lock)}, async () => { fs.writeFileSync(${JSON.stringify(path.join(dir, "in"))}, ""); await new Promise((r) => setTimeout(r, 6000)); }, 2000);`,
    ], { stdio: "ignore" });
    for (let waited = 0; !fs.existsSync(path.join(dir, "in")) && waited < 60_000; waited += 25) await new Promise((resolve) => setTimeout(resolve, 25));
    const hourAgo = new Date(Date.now() - 3_600_000);
    fs.utimesSync(lock, hourAgo, hourAgo);
    expect(await withLockBy(lock, Date.now() + 3000, () => "ran", "missed", 2000)).toBe("missed");
    await new Promise((resolve) => holder.on("close", resolve));
  }, 60_000);

  it("recovers empty/zero pid locks and preserves a replacement holder's lock on release", async () => {
    for (const corruptPid of ["", "0", "nan"]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-lock-pid-"));
      dirs.push(dir);
      const lock = path.join(dir, "lock");
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, "pid"), corruptPid);
      let entered = false;
      await withLock(lock, () => { entered = true; });
      expect(entered).toBe(true);
      expect(fs.readdirSync(dir)).toEqual([]);
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-lock-owner-"));
    dirs.push(dir);
    const lock = path.join(dir, "lock");
    await withLock(lock, () => {
      fs.writeFileSync(path.join(lock, "owner"), "other-holder");
    });
    expect(fs.existsSync(lock)).toBe(true);
    expect(fs.readFileSync(path.join(lock, "owner"), "utf8")).toBe("other-holder");
  });

  it("takes over a lock another boot of the machine left though a process has its holder's pid, gives a caller with a deadline its turn back when a live holder keeps the lock, and fails on a path that can never be a lock", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-lock-"));
    dirs.push(dir);
    const lock = path.join(dir, "lock");
    const held = (boot?: string) => {
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, "pid"), String(process.pid));
      if (boot !== undefined) fs.writeFileSync(path.join(lock, "boot"), boot);
    };
    held("the boot the image was saved on");
    expect(await withLock(lock, () => "taken over")).toBe("taken over");
    held();
    const began = Date.now();
    expect(await withLockBy(lock, began + 300, () => "ran", "missed")).toBe("missed");
    expect([Date.now() - began < 5_000, fs.readdirSync(dir), fs.readFileSync(path.join(lock, "pid"), "utf8")]).toEqual([true, ["lock"], String(process.pid)]);
    fs.rmSync(lock, { recursive: true });
    expect(await withLockBy(lock, Date.now() + 300, () => "ran", "missed")).toBe("ran");
    fs.writeFileSync(lock, "not a lock");
    await expect(withLock(lock, () => "ran")).rejects.toThrow();
  }, 60_000);
});

describe("providers", () => {
  it("sizes boat sandboxes with headroom over the run limit", () => {
    expect(boatTypeFor(2 * 1024 ** 3, 2)).toBe("small");
    expect(boatTypeFor(8 * 1024 ** 3, 4)).toBe("large");
    expect(boatTypeFor(16 * 1024 ** 3, 4)).toBe("xlarge");
    expect(boatTypeFor(64 * 1024 ** 3, 4, "large")).toBe("large");
  });

  it("has a boat box keep itself on for its idle time, renewed at a third of it and every four minutes at least, and leaves an ssh box alone", () => {
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-cache-"));
    dirs.push(cache);
    vi.stubEnv("XDG_CACHE_HOME", cache);
    try {
      expect(boatProvider("boat", { kind: "boat" }).stayOn()).toEqual({ argv: ["boat", "extend", "self", "--ttl", "1800"], everyMs: 240_000, idleMs: 1_800_000 });
      expect(boatProvider("boat", { kind: "boat", idleMinutes: 12 }).stayOn()).toEqual({ argv: ["boat", "extend", "self", "--ttl", "720"], everyMs: 240_000, idleMs: 720_000 });
      expect(providerFor({ defaultProvider: "pool", providers: { pool: { kind: "ssh", boxes: [] } }, homeFiles: [], onUnavailable: "fail" }, null).stayOn()).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("believes an answer over ssh from a sandbox it renewed within its lifetime, asks boat about an older one, and resumes one boat has stopped though it still answers", async () => {
    const { cache, bin, script } = fakeTools();
    // A sandbox that answers ssh whatever its state, as a stopped one does for minutes, and a boat that resumes it when told to.
    script("ssh", `echo "$*" >> "${bin}/ssh-calls"`);
    script("boat", `echo "$1 $2" >> "${bin}/boat-calls"
[ "$1" != resume ] || : > "${bin}/resumed"
state=stopped; [ ! -f "${bin}/resumed" ] || state=running
echo '{"sandbox":{"id":"bx_1","state":"'$state'","type":"large","sshEndpoint":"box.test:22"}}'`);
    const calls = (tool: "ssh" | "boat") => {
      const file = path.join(bin, `${tool}-calls`);
      const made = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
      fs.rmSync(file, { force: true });
      return made;
    };
    const worktree = { path: "/w", gitDir: "/w/.git", commonDir: "/w/.git", repoKey: "r", key: "k1", origin: null };
    const renewed = (ago: number) => write(cache, "vibestack/remote/boat/k1.json", JSON.stringify({ id: "bx_1", worktree: "/w", host: "box.test", port: 22, extendedAt: Date.now() - ago, type: "large" }));
    vi.stubEnv("XDG_CACHE_HOME", cache);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      const acquire = async () => (await boatProvider("boat", { kind: "boat" }).acquire({ worktree, memoryBytes: 1024 ** 3, cpus: 2, pinned: null })).name;
      renewed(60_000);
      expect([await acquire(), calls("boat")]).toEqual(["bx_1", []]);
      renewed(2 * 60 * 60_000);
      expect(await acquire()).toBe("bx_1");
      expect(calls("boat")).toEqual(expect.arrayContaining(["info bx_1", "resume bx_1"]));
      expect(calls("ssh").some((line) => line.includes("-O exit"))).toBe(true);
      renewed(2 * 60 * 60_000);
      expect([await acquire(), calls("boat")]).toEqual(["bx_1", ["info bx_1"]]);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 120_000);

  it("asks boat again for a minute while this machine has no network, adopts a sandbox a `boat new` that never answered made instead of making a smaller one beside it, and names what boat said", async () => {
    const { cache, bin, script } = fakeTools();
    script("ssh", "exit 0");
    // Offline for the first two questions; a `new` that is killed for taking too long, though its sandbox comes up.
    script("boat", `echo "$1 $2" >> "${bin}/boat-calls"
n=$(($(cat "${bin}/n" 2>/dev/null || echo 0) + 1)); echo $n > "${bin}/n"
if [ $n -le 2 ] && [ ! -f "${bin}/online" ]; then echo '{"error":"could not reach the Boat API at https://boat.dev: tcp connect error","event":"error"}'; exit 1; fi
case "$1" in
  limits) echo '{"machineTypes":[{"type":"default","available":true},{"type":"large","available":true}]}' ;;
  list) if [ -f "${bin}/made" ]; then echo '[{"id":"bx_9","name":"vs w2 k2","state":"running"}]'; else echo '[]'; fi ;;
  new) : > "${bin}/made"; exit 124 ;;
  info) echo '{"sandbox":{"id":"'$2'","state":"running","type":"large","sshEndpoint":"box.test:22"}}' ;;
esac`);
    const calls = () => fs.readFileSync(path.join(bin, "boat-calls"), "utf8").trim().split("\n");
    const want = (name: string, key: string) => ({ worktree: { path: `/${name}`, gitDir: "/w/.git", commonDir: "/w/.git", repoKey: "r", key, origin: null }, memoryBytes: 10 * 1024 ** 3, cpus: 2, pinned: null });
    vi.stubEnv("XDG_CACHE_HOME", cache);
    vi.stubEnv("XDG_CONFIG_HOME", cache);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      const provider = boatProvider("boat", { kind: "boat" });
      write(cache, "vibestack/remote/boat/k1.json", JSON.stringify({ id: "bx_1", worktree: "/w", host: null, port: null, extendedAt: 0, type: "large" }));
      expect((await provider.acquire(want("w", "k1"))).name).toBe("bx_1");
      expect(calls().slice(0, 3)).toEqual(["info bx_1", "info bx_1", "info bx_1"]);

      fs.writeFileSync(path.join(bin, "online"), "");
      fs.rmSync(path.join(bin, "boat-calls"));
      expect((await provider.acquire(want("w2", "k2"))).name).toBe("bx_9");
      expect(calls().filter((call) => call.startsWith("new "))).toHaveLength(1);
      expect(readState<{ id: string }>("boat", "k2")?.id).toBe("bx_9");

      fs.rmSync(path.join(bin, "online"));
      fs.writeFileSync(path.join(bin, "n"), "0");
      await expect(provider.existing(want("w", "k1"), false)).rejects.toThrow(/^boat info: could not reach the Boat API/);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 120_000);

  it("reads boat's JSON and JSON-lines output", () => {
    const lines = '{"event":"creating"}\n{"event":"ready","sandbox":{"id":"sb_1","ip":"2a01::1"}}\n';
    const values = jsonValues(lines);
    expect(findKey(values.find((v) => findKey(v, "event") === "ready"), "id")).toBe("sb_1");
    expect(addressOf({ sandbox: { ip: "1.2.3.4", sshEndpoint: null } })).toEqual({ host: "1.2.3.4", port: null });
    expect(addressOf({ sshEndpoint: "ssh.boat.dev:22042", ip: "2a01::1" })).toEqual({ host: "ssh.boat.dev", port: 22042 });
    expect(addressOf({ sshEndpoint: "[2a01::1]:2201" })).toEqual({ host: "2a01::1", port: 2201 });
  });

  it("names a worktree by its repository and path, reading origin from the repository's config", () => {
    const dir = repo({ "a.txt": "a\n" });
    git(dir, "remote", "add", "origin", "git@github.com:lalalune/vibestack.git");
    const worktree = findWorktree(path.join(dir, "."))!;
    expect(worktree.origin).toBe("git@github.com:lalalune/vibestack.git");
    expect(worktree.repoKey).toMatch(/^lalalune-vibestack-[0-9a-f]{6}$/);
    expect(worktree.path).toBe(fs.realpathSync(dir));
  });

  it("normalizes origins for keys and seeding", () => {
    expect(normalizeOrigin("git@github.com:lalalune/vibestack.git")).toEqual({ key: "github.com/lalalune/vibestack", https: "https://github.com/lalalune/vibestack" });
    expect(normalizeOrigin("https://x-access-token:abc@github.com/a/b.git")).toEqual({ key: "github.com/a/b", https: "https://github.com/a/b" });
    expect(normalizeOrigin("ssh://git@github.com/a/b")).toEqual({ key: "github.com/a/b", https: "https://github.com/a/b" });
  });
});

describe("images", () => {
  const MINUTE = 60_000, HOUR = 60 * MINUTE;
  const now = Date.parse("2026-12-02T12:00:00.000Z");
  const box: BoxFacts = { setup: "s1", provision: "p1", node: "26.13.1", specResults: 2000, depot: "/Users/me/.vibestack-depot" };
  const image = (changed: Partial<ImageFacts> = {}): ImageFacts => ({ name: "vs-r-1", savedAt: new Date(now - HOUR).toISOString(), ...box, ...changed });

  it("calls an image stale when there is none, when it has no facts, when Node, setup or provision differ, when the box holds 500 more spec results or a fifth more, and after three days", () => {
    const fresh: ImageDebt = { kind: "fresh" };
    const stale = (why: Extract<ImageDebt, { kind: "stale" }>["why"]): ImageDebt => ({ kind: "stale", why });
    const table: [ImageFacts | null, BoxFacts, ImageDebt][] = [
      [null, box, stale("none")],
      [image({ savedAt: "", setup: "", provision: "", node: "", specResults: 0 }), box, stale("unknown")],
      [image(), box, fresh],
      [image({ node: "26.12.0" }), box, stale("node")],
      [image({ setup: "s0" }), box, stale("setup")],
      [image({ provision: "p0" }), box, stale("provision")],
      [image({ specResults: 9500 }), { ...box, specResults: 10_000 }, stale("spec")],
      [image({ specResults: 9501 }), { ...box, specResults: 10_000 }, fresh],
      [image({ specResults: 100 }), { ...box, specResults: 121 }, stale("spec")],
      [image({ specResults: 100 }), { ...box, specResults: 120 }, fresh],
      [image({ specResults: 0 }), { ...box, specResults: 0 }, fresh],
      [image({ specResults: 3000 }), box, fresh],
      [image({ savedAt: new Date(now - 72 * HOUR).toISOString() }), box, fresh],
      [image({ savedAt: new Date(now - 72 * HOUR - 1).toISOString() }), box, stale("age")],
    ];
    expect(table.map(([saved, held]) => debt(saved, held, now))).toEqual(table.map(([, , due]) => due));
  });

  it("saves a stale image at most every six hours, and never replaces an image whose depot new boxes can use by one from a box that keeps its depot elsewhere", () => {
    const elsewhere = "/home/user/.vibestack/depot";
    const old = (hours: number, changed: Partial<ImageFacts> = {}) => image({ setup: "s0", savedAt: new Date(now - hours * HOUR).toISOString(), ...changed });
    const table: [ImageFacts | null, BoxFacts, string | null][] = [
      [null, box, "none"],
      [null, { ...box, depot: elsewhere }, "none"],
      [image(), box, null],
      [image({ savedAt: "" }), box, "unknown"],
      [old(5.9), box, null],
      [old(6), box, "setup"],
      [old(80, { setup: box.setup }), box, "age"],
      [old(6), { ...box, depot: elsewhere }, null],
      [old(6, { depot: elsewhere }), box, "setup"],
      [old(6, { depot: elsewhere }), { ...box, depot: elsewhere }, "setup"],
    ];
    expect(table.map(([saved, held]) => saveDue(saved, held, now, "/Users/me"))).toEqual(table.map(([, , why]) => why));
  });

  it("starts a save after a green run when the image is behind, not within an hour of one that started or failed nor within six hours of one that worked; says a failed save once and keeps the image before it; keeps the image a save replaced until the next save removes it", async () => {
    const laptop = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-laptop-"));
    dirs.push(laptop);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(laptop, "config"));
    vi.stubEnv("XDG_CACHE_HOME", path.join(laptop, "cache"));
    const configure = (templates: Record<string, string | ImageFacts>, templateFacts?: Record<string, ImageFacts>) => write(laptop, "config/vibestack/remote.json", JSON.stringify({ defaultProvider: "boat", providers: { boat: { kind: "boat", idleMinutes: 20, templates, templateFacts } } }));
    const other = image({ name: "vs-other" });
    configure({ other });
    const worktree = { path: "/w", gitDir: "/w/.git", commonDir: "/w/.git", repoKey: "r", key: "k", origin: null };
    const held: BoxFacts = { ...box, depot: path.join(os.homedir(), ".vibestack-depot") };
    const more: BoxFacts = { ...held, specResults: held.specResults + 600 };
    const stored: string[] = [];
    const calls: string[] = [];
    let failing = false;
    const provider = {
      name: "boat",
      images: {
        save: (_box: unknown, name: string) => {
          if (failing) return Promise.reject(new Error("boat snapshot: all 10 saved snapshots are in use\nsee boat billing"));
          stored.push(name);
          calls.push(`save ${name}`);
          return Promise.resolve();
        },
        remove: (name: string) => { stored.splice(stored.indexOf(name), 1); calls.push(`remove ${name}`); return Promise.resolve(); },
        list: () => Promise.resolve([...stored]),
      },
    };
    let clock = now;
    let started = 0;
    const greenRun = (facts: BoxFacts) => {
      const said: string[] = [];
      const before = started;
      afterRun({ provider, worktree, facts, say: (text) => said.push(text), now: clock, start: () => { started++; } });
      return { started: started - before, said };
    };
    const target = { name: "bx_1", ssh: { host: "", port: null, user: null, identityFile: null, hostKeyAlias: null, knownHostsFile: null } };
    const save = (facts: BoxFacts | null, force = false) => saveImage({
      provider, worktree, force, now: () => clock, seal: () => Promise.resolve({ box: target, sealed: facts ? { facts, busy: 0 } : { facts: null, busy: 2 } }),
    });
    const recorded = () => imageOf(loadMachine(), "boat", "r");
    const quiet = { started: 0, said: [] };
    try {
      expect(greenRun(held)).toEqual({ started: 1, said: [expect.stringContaining("saving this box as the repository's image in the background (it has none yet)")] });
      clock += 10 * MINUTE;
      expect(greenRun(held)).toEqual(quiet);
      failing = true;
      await expect(save(held)).rejects.toThrow(/all 10 saved snapshots/);
      clock += 10 * MINUTE;
      expect([recorded(), greenRun(held)]).toEqual([null, { started: 0, said: [expect.stringContaining("failed 10m ago: boat snapshot: all 10 saved snapshots are in use. New boxes start from nothing")] }]);
      clock += 10 * MINUTE;
      expect([greenRun(held), describeImage("boat", worktree, clock)]).toEqual([quiet, { line: expect.stringContaining("none yet") as string, failure: expect.stringContaining("failed 20m ago: boat snapshot: all 10") as string }]);
      clock += 41 * MINUTE;
      expect(greenRun(held).started).toBe(1);

      failing = false;
      const first = imageName("r", clock);
      expect(await save(held)).toMatchObject({ kind: "saved", replaced: null, image: { name: first } });
      const firstImage = { name: first, savedAt: new Date(clock).toISOString(), ...held };
      expect(loadMachine().providers.boat).toMatchObject({ templates: { r: first, other: other.name }, templateFacts: { r: firstImage, other } });
      expect([recorded(), stored, imageOf(loadMachine(), "boat", "other"), describeImage("boat", worktree, clock).failure])
        .toEqual([firstImage, [first], other, null]);
      clock += 2 * HOUR;
      expect([greenRun(held), greenRun(more), describeImage("boat", worktree, clock).line]).toEqual([quiet, quiet, expect.stringContaining("saved 2h ago; behind (this box holds 600 more spec results)")]);
      clock += 4 * HOUR + MINUTE;
      expect(greenRun(more)).toEqual({ started: 1, said: [expect.stringContaining("(this box holds 600 more spec results)")] });

      failing = true;
      await expect(save(more)).rejects.toThrow();
      expect([recorded()?.name, stored]).toEqual([first, [first]]);
      failing = false;
      clock += 61 * MINUTE;
      const second = imageName("r", clock);
      expect(await save(more)).toMatchObject({ kind: "saved", replaced: first });
      // The image it replaced is kept until the next save, so a worse new one can be undone.
      expect([recorded(), stored, calls.at(-1)]).toEqual([{ name: second, savedAt: new Date(clock).toISOString(), ...more }, [first, second], `save ${second}`]);
      expect(await save(more)).toEqual({ kind: "fresh", image: recorded() });
      clock += MINUTE;
      expect([await save(more, true), stored, calls.slice(-2)]).toEqual([expect.objectContaining({ kind: "saved", replaced: second }), [second, imageName("r", clock)], [`save ${imageName("r", clock)}`, `remove ${first}`]]);
      expect([await save(null, true), greenRun({ ...more, node: "27.0.0" })]).toEqual([{ kind: "busy", jobs: 2 }, quiet]);

      // An image saved before images had facts is replaced after the next green run, and kept beside the new one.
      configure({ r: "vs-r" }, { r: firstImage });
      stored.splice(0, stored.length, "vs-r");
      clock += 11 * MINUTE;
      expect(greenRun(more)).toEqual({ started: 1, said: [expect.stringContaining("(it was saved by an older vibestack)")] });
      const third = imageName("r", clock);
      expect([await save(more), stored, recorded()?.name]).toEqual([expect.objectContaining({ kind: "saved", replaced: "vs-r" }), ["vs-r", third], third]);

      // Undone by recording the kept image again: the next save removes the one the undo replaced, and keeps the undone one.
      await recordImage("boat", "r", { ...more, name: "vs-r", savedAt: new Date(clock).toISOString() });
      clock += 7 * HOUR;
      const fourth = imageName("r", clock);
      expect([await save(more, true), [...stored].sort()]).toEqual([expect.objectContaining({ kind: "saved", replaced: "vs-r" }), ["vs-r", fourth].sort()]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The real client and box agent, with `boat` and `ssh` replaced by programs for which one directory (and the depot beside it) is every sandbox's disk: a snapshot archives it, and a sandbox made from one starts as that archive.
  it("saves a box as the repository's image after its first green run; a new worktree's sandbox starts from it with the image's spec results and none of its worktrees; a sandbox whose image is gone starts without one and forgets it", async () => {
    const laptop = fs.mkdtempSync("/tmp/vsl-");
    const home = fs.mkdtempSync("/tmp/vsb-");
    dirs.push(laptop, home);
    const made = repo({ "a.txt": "a\n", "vibestack.json": JSON.stringify({ remote: { setup: [], include: [], provision: [], node: process.versions.node } }) });
    const dir = `${made}.My_App.JS`;
    fs.renameSync(made, dir);
    dirs.push(dir);
    write(dir, ".git/vibestack-remote.json", "{}");
    const config = path.join(laptop, ".config", "vibestack", "remote.json");
    write(laptop, ".config/vibestack/remote.json", JSON.stringify({ defaultProvider: "boat", providers: { boat: { kind: "boat" } }, homeFiles: [] }));
    const depot = path.join(laptop, ".vibestack-depot");
    const script = (name: string, body: string) => { write(laptop, `bin/${name}`, body); fs.chmodSync(path.join(laptop, "bin", name), 0o755); };
    script("ssh", `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -O) exit 0 ;;
    -o|-p|-i|-L) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
case "$*" in "bash -s -- "*) cat > /dev/null; exit 0 ;; esac
cd "${home}" && HOME="${home}" exec sh -c "$*"
`);
    script("boat", `#!/bin/sh
state="${laptop}/boat"
mkdir -p "$state/snaps"
echo "$*" >> "$state/calls"
empty() { mkdir -p "${depot}"; find "${home}" "${depot}" -mindepth 1 -maxdepth 1 -exec rm -rf {} +; }
case "$1" in
  limits) echo '{"machineTypes":[{"type":"small","available":true},{"type":"default","available":true},{"type":"large","available":true}]}' ;;
  new)
    from=""
    while [ $# -gt 0 ]; do [ "$1" = --from ] && from="$2"; shift; done
    if [ -n "$from" ]; then
      [ -f "$state/snaps/$from.tar" ] || { echo '{"error":"saved snapshot not found"}'; exit 1; }
      empty
      tar -xf "$state/snaps/$from.tar" -C "${home}" && tar -xf "$state/snaps/$from.depot" -C "${depot}"
    else
      empty
      mkdir -p "${home}/.vibestack/node/bin" && ln -s "${process.execPath}" "${home}/.vibestack/node/bin/node"
    fi
    n=$(($(cat "$state/n" 2>/dev/null || echo 0) + 1))
    echo $n > "$state/n"
    touch "$state/new-bx_$n"
    echo "{\\"event\\":\\"ready\\",\\"id\\":\\"bx_$n\\"}" ;;
  info)
    # As boat does at times, the first question about a sandbox it has just made fails.
    if [ -f "$state/new-$2" ]; then rm -f "$state/new-$2"; echo '{"error":"sandbox not found"}'; exit 1; fi
    echo "{\\"sandbox\\":{\\"id\\":\\"$2\\",\\"state\\":\\"running\\",\\"type\\":\\"large\\",\\"ip\\":\\"127.0.0.1\\"}}" ;;
  snapshot)
    if [ "$2" = rm ]; then rm -f "$state/snaps/$3.tar" "$state/snaps/$3.depot"
    elif ! printf '%s' "$3" | grep -Eq '^[a-z0-9][a-z0-9-]{0,62}$'; then echo '{"error":"Snapshot names are 1-63 lowercase letters, digits, or dashes, starting with a letter or digit."}'; exit 1
    else tar -cf "$state/snaps/$3.depot" -C "${depot}" . && { tar -cf "$state/snaps/$3.tar" -C "${home}" . 2>/dev/null || true; } && touch "$state/snaps/$3.pending"
    fi ;;
  snapshots)
    printf '{"named":['
    sep=""
    for f in "$state"/snaps/*.tar; do
      [ -f "$f" ] || continue
      status=ready
      if [ -f "\${f%.tar}.pending" ]; then status=pending; rm -f "\${f%.tar}.pending"; fi
      printf '%s{"name":"%s","status":"%s"}' "$sep" "$(basename "$f" .tar)" "$status"; sep=","
    done
    echo ']}' ;;
esac
`);
    const client = async (cwd: string, command: string) => {
      const child = spawn(process.execPath, [path.join(import.meta.dirname, "..", "cli.ts"), "exec", "vsr", "sh", "-c", command], {
        cwd, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, HOME: laptop, XDG_CONFIG_HOME: "", XDG_CACHE_HOME: "", VIBESTACK_REMOTE: "", VIBESTACK_REMOTE_SIDE: undefined, PATH: `${path.join(laptop, "bin")}:${process.env.PATH}` },
      });
      let out = "", err = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
      return { code: await new Promise<number | null>((resolve) => child.on("close", resolve)), out, err };
    };
    const boatConfig = () => (JSON.parse(fs.readFileSync(config, "utf8")) as { providers: { boat: { templates?: Record<string, string>; templateFacts?: Record<string, ImageFacts> } } }).providers.boat;
    const recorded = () => Object.values(boatConfig().templateFacts ?? {})[0];
    const boatCalls = () => read(laptop, "boat/calls").split("\n");
    const worktreeAt = (name: string) => { git(dir, "worktree", "add", "-q", "--detach", path.join(laptop, name)); return path.join(laptop, name); };
    const entry = "simulate-0123456789abcdef01234567.json.zst";

    const first = await client(dir, `mkdir -p .spec-cache && echo r > .spec-cache/${entry}`);
    expect(first).toMatchObject({ code: 0, err: expect.stringContaining("saving this box as the repository's image in the background (it has none yet)") as string });
    const saved = await until(recorded, "the image to be recorded");
    expect(saved).toEqual({ name: expect.stringMatching(/^vs-.+-[0-9a-z]+$/) as string, savedAt: expect.any(String) as string, setup: "", provision: "", node: process.versions.node, specResults: 1, depot });
    expect(Object.values(boatConfig().templates ?? {})).toEqual([saved.name]);
    // Recorded once boat lists it ready, not when `boat snapshot` returns.
    const calls = boatCalls();
    expect(calls.slice(calls.indexOf(`snapshot bx_1 ${saved.name}`)).filter((call) => call.startsWith("snapshots ")).length).toBe(2);

    const second = await client(worktreeAt("w2"), `cat .spec-cache/${entry}`);
    expect(second).toMatchObject({ code: 0, out: "r\n", err: expect.stringContaining("box bx_2 started as a copy of bx_1: kept its depot, repositories and tools, removed 1 worktree and its runs") as string });
    expect(second.err).not.toContain("saving this box");
    expect([boatCalls().some((call) => call.startsWith("new ") && call.includes(`--from ${saved.name}`)), fs.readdirSync(path.join(home, "vs")), fs.readdirSync(path.join(home, ".vibestack", "state"))])
      .toEqual([true, [expect.stringMatching(/^w2-/)], [expect.stringMatching(/^w2-/)]]);

    for (const file of fs.readdirSync(path.join(laptop, "boat", "snaps"))) fs.rmSync(path.join(laptop, "boat", "snaps", file));
    const third = await client(worktreeAt("w3"), `test ! -e .spec-cache/${entry} && echo cold`);
    expect(third).toMatchObject({ code: 0, out: "cold\n", err: expect.stringContaining(`the image ${saved.name} no longer exists (saved snapshot not found); starting without one`) as string });
    expect([recorded(), boatConfig().templates]).toEqual([undefined, {}]);
  }, 300_000);
});

describe("depot", () => {
  const step = (command: string, inputs = "i1") => ({ command, inputs });
  const record = (epoch: string, ...steps: SetupRecord["steps"]): SetupRecord => ({ epoch, steps });

  it("keeps the longest matching prefix of the setup steps", () => {
    const wanted = record("e1", step("install"), step("gen"));
    const table: [SetupRecord | null, boolean, number][] = [
      [null, true, 0],
      [record("e1", step("install"), step("gen")), true, 2],
      [record("e1", step("install")), true, 1],
      [record("e1", step("install"), step("gen"), step("old")), true, 2],
      [record("e1", step("install", "i0"), step("gen", "i0")), true, 0],
      [record("e1", step("other"), step("gen")), true, 0],
      [record("e0", step("install"), step("gen")), true, 0],
      [record("e1", step("install"), step("gen")), false, 0],
    ];
    for (const [recorded, installed, keep] of table) {
      expect({ recorded, installed, plan: planSetup(recorded, wanted, installed) }).toEqual({ recorded, installed, plan: { keep, run: wanted.steps.slice(keep) } });
    }
  });

  it("runs provision when its commands, the lockfiles it saw or its tools changed, never because a tool home grew, a tool pruned its own cache or apt upgraded a package", () => {
    const done: ProvisionRecord = { commands: "c1", locks: ["l1", "l0"], tools: [".quint/x", "c/vibestack/programs/.corrupt-1", "dpkg 10 1"], at: "2026-12-01T00:00:00Z" };
    const table: [ProvisionRecord | null, string, string, string[], boolean][] = [
      [null, "c1", "l1", [], true],
      [done, "c1", "l1", [".quint/x"], false],
      [done, "c1", "l0", [".quint/x"], false],
      [done, "c1", "l1", [".cache/vibestack/programs", ".quint/x"], false],
      [done, "c2", "l1", [".quint/x"], true],
      [done, "c1", "l2", [".quint/x"], true],
      [done, "c1", "l1", [], true],
    ];
    for (const [recorded, commands, locks, tools, due] of table) {
      expect({ commands, locks, tools, due: provisionDue(recorded, commands, locks, tools) }).toEqual({ commands, locks, tools, due });
    }
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-home-"));
    dirs.push(home);
    for (const file of ["depot/cache/vibestack/installations/installed-0123456789abcdef01234567.json.zst", "depot/cache/vibestack/dafny/4.11.0/dafny/dafny", "depot/cache/vibestack/programs/.corrupt-1/x", ".quint/rust-evaluator-1/quint_evaluator", ".cache/vibestack/dafny/4.11/dafny"]) write(home, file, "");
    const homes = () => toolFingerprint(path.join(home, "depot", "cache"), home).map((tool) => path.relative(home, tool));
    const held = homes();
    expect(held).toEqual([".quint/rust-evaluator-1", "depot/cache/vibestack/dafny", "depot/cache/vibestack/dafny/4.11.0", "depot/cache/vibestack/installations", "depot/cache/vibestack/programs"]);
    fs.rmSync(path.join(home, "depot/cache/vibestack/installations"), { recursive: true });
    fs.mkdirSync(path.join(home, "depot/cache/vibestack/installations"));
    expect(homes()).toEqual(held);
  });

  it("keeps the depot under the laptop's home when a hard link from it reaches the worktree, else under the box's own until one does", () => {
    const box = fs.mkdtempSync("/tmp/vsd-");
    dirs.push(box);
    const home = path.join(box, "Users", "me");
    const worktree = path.join(home, "src", "wt");
    fs.mkdirSync(worktree, { recursive: true });
    expect(openDepot(home, worktree, path.join(box, "state"))).toEqual({ root: path.join(home, ".vibestack-depot"), store: "linked" });
    write(box, "blocked", "");
    expect(openDepot(path.join(box, "blocked"), worktree, path.join(box, "own"))).toEqual({ root: path.join(box, "own", "depot"), store: "linked" });
    expect(fs.readdirSync(path.dirname(worktree))).toEqual(["wt"]);
    fs.rmSync(path.join(box, "blocked"));
    expect(openDepot(path.join(box, "blocked"), worktree, path.join(box, "own"))).toEqual({ root: path.join(box, "blocked", ".vibestack-depot"), store: "linked" });
  });

  it("forgets pool entries nobody touched and Turbo artifacts nobody hit for long, an artifact aged by the newest of its files, and the oldest past a cap, once a day, and again after a pass that was cut short", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-depot-"));
    dirs.push(root);
    const paths = depotPaths({ root, store: "linked" }, "r");
    const GB = 1024 ** 3;
    const ago = (hours: number) => new Date(Date.now() - hours * 60 * 60_000);
    const put = (dir: string, file: string, bytes: number, age: Date) => {
      write(dir, file, "x");
      fs.truncateSync(path.join(dir, file), bytes);
      fs.utimesSync(path.join(dir, file), age, age);
    };
    put(paths.pool, ".spec-cache/action-old.json.zst", 1, ago(40 * 24));
    put(paths.pool, ".spec-cache/action-new.json.zst", 1, ago(0));
    put(paths.pool, ".spec-cache/action-big.json.zst", 3 * GB, ago(1));
    put(paths.pool, ".spec-cache/action-bigger.json.zst", 3 * GB, ago(2));
    put(paths.pool, "ledger.json", 1, ago(40 * 24));
    put(paths.turbo, "old.tar.zst", 1, ago(40 * 24));
    for (const [name, age] of [["f00d.tar.zst", ago(40 * 24)], ["f00d-meta.json", ago(40 * 24)], ["f00d-manifest.json", ago(0)], ["dead.tar.zst", ago(40 * 24)], ["dead-manifest.json", ago(15 * 24)]] as const) put(paths.turbo, name, 1, age);
    for (const [hours, name] of ["a", "b", "c"].entries()) put(paths.turbo, `${name}.tar.zst`, 3 * GB, ago(hours + 1));
    const left = () => [fs.readdirSync(path.join(paths.pool, ".spec-cache")), fs.readdirSync(paths.turbo), fs.existsSync(paths.ledger)];
    const before = left();
    expect([await gcDepot(root, Date.now(), 0), left()]).toEqual([{ freedBytes: 0, finished: false }, before]);
    expect(await gcDepot(root, Date.now())).toEqual({ freedBytes: 4 + 6 * GB, finished: true });
    expect(left()).toEqual([["action-big.json.zst", "action-new.json.zst"], ["a.tar.zst", "b.tar.zst", "f00d-manifest.json", "f00d-meta.json", "f00d.tar.zst"], true]);
    expect(await gcDepot(root, Date.now())).toBeNull();
  });

  it("copies spec results where the depot is on another device, whole and with their times, and takes none back that it forgot", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-copied-"));
    dirs.push(root);
    const paths = depotPaths({ root: path.join(root, "depot"), store: "copied" }, "r");
    const entry = ".spec-cache/action-0123456789abcdef01234567.json.zst";
    const forgotten = ".spec-cache/action-fedcba9876543210fedcba98.json.zst";
    const [one, two] = [path.join(root, "wt1"), path.join(root, "wt2")];
    write(one, entry, "result");
    write(one, forgotten, "old");
    const wholeSecond = (ms: number) => new Date(Math.floor(ms / 1000) * 1000);
    const [longAgo, justNow, used] = [wholeSecond(Date.now() - 40 * 24 * 60 * 60_000), wholeSecond(Date.now() - 5000), wholeSecond(Date.now() + 60_000)];
    fs.utimesSync(path.join(one, forgotten), longAgo, longAgo);
    fs.utimesSync(path.join(one, entry), justNow, justNow);
    const seen = (dir: string) => { const stat = fs.statSync(path.join(dir, entry)); return { text: read(dir, entry), links: stat.nlink, at: stat.mtimeMs }; };
    const made = seen(one);

    expect([await harvest(paths, one, "copied", "rw"), await harvest(paths, one, "copied", "rw")]).toEqual([1, 0]);
    expect([seen(paths.pool), fs.readdirSync(path.join(paths.pool, ".spec-cache"))]).toEqual([made, [path.basename(entry)]]);
    fs.mkdirSync(two);
    expect([seedPool(paths.pool, two, "copied"), seedPool(paths.pool, two, "copied")]).toEqual([1, 0]);
    expect([seen(two), fs.readdirSync(path.join(two, ".spec-cache"))]).toEqual([made, [path.basename(entry)]]);

    fs.utimesSync(path.join(two, entry), used, used);
    expect([await harvest(paths, two, "copied", "rw"), seen(paths.pool).at]).toEqual([0, used.getTime()]);
    expect((JSON.parse(read(paths.pool, "ledger.json")) as Ledger).fresh).toEqual([`.spec-cache/${path.basename(entry)}`]);
  });

  function aroundFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-around-"));
    dirs.push(root);
    const depot = { root: path.join(root, "depot"), store: "linked" } as const;
    const worktree = path.join(root, "wt");
    return { depot, worktree };
  }

  it("shares what a command has computed while it still runs, so a run that is killed later loses none of it", async () => {
    const { depot, worktree } = aroundFixture();
    const entry = "action-0123456789abcdef01234567.json.zst";
    let exit: () => void = () => undefined;
    const said: string[] = [];
    const warming = around({ depot, repoKey: "r", worktree, node: BOX_NODE, packs: null, seeded: 0, say: (line) => said.push(line) }, { exited: new Promise<void>((resolve) => { exit = resolve; }) }, 20);
    write(worktree, `.spec-cache/${entry}`, "result");
    await until(() => (fs.existsSync(path.join(depotPaths(depot, "r").pool, ".spec-cache", entry)) ? true : undefined), "the entry to reach the pool", 30_000);
    exit();
    expect(await warming.report).toEqual({ seeded: 0, harvested: 1, pulled: 0, pulledBytes: 0, pushed: 0, pushedBytes: 0, rejected: 0, store: "linked" });
    await warming.shared;
    expect(said).toEqual(["[remote] warm: 0 spec results seeded, 1 new\n"]);
  });

  it("says in one line what the pool and the shared store did for a run, what went wrong once however many rounds, of exchanges or of harvests, it went wrong in, and nothing when nothing happened", async () => {
    const { depot, worktree } = aroundFixture();
    const rounds: string[] = [];
    const refusing = http.createServer((req, res) => { rounds.push(req.url ?? ""); res.writeHead(401).end(); });
    await new Promise<void>((resolve) => refusing.listen(0, "127.0.0.1", resolve));
    const packs: PackRemote = { apiUrl: `http://127.0.0.1:${(refusing.address() as { port: number }).port}`, token: "t", mode: "rw" };
    const during = async (shared: PackRemote | null, work: () => void, roundsMs = 0) => {
      let exit: () => void = () => undefined;
      const said: string[] = [];
      const before = rounds.length;
      const warming = around({ depot, repoKey: "r", worktree, node: BOX_NODE, packs: shared, seeded: 0, say: (line) => said.push(line) }, { exited: new Promise<void>((resolve) => { exit = resolve; }) }, 1_000);
      work();
      if (shared) await until(() => (rounds.length - before >= 2 ? true : undefined), "two rounds with the store", 30_000);
      await sleep(roundsMs);
      exit();
      await warming.report;
      await warming.shared;
      return said;
    };
    try {
      expect(await during(null, () => undefined)).toEqual([]);
      expect(await during(packs, () => write(worktree, ".spec-cache/action-0123456789abcdef01234567.json.zst", "result")))
        .toEqual(["[remote] warm: 0 spec results seeded, 1 new; the cache turned this box's token away (HTTP 401)\n"]);
      expect(await during(packs, () => undefined)).toEqual(["[remote] warm: the cache turned this box's token away (HTTP 401)\n"]);
      // A pool it cannot write to: every harvest round fails, and the run hears it once.
      const pool = path.join(depotPaths(depot, "r").pool, ".spec-cache");
      fs.rmSync(pool, { recursive: true, force: true });
      fs.writeFileSync(pool, "not a directory");
      expect(await during(null, () => undefined, 3500)).toEqual([expect.stringMatching(/^\[remote\] warm: failed: [^\n]*\n$/)]);
    } finally {
      refusing.closeAllConnections();
      await new Promise((resolve) => refusing.close(resolve));
    }
  }, 120_000);

  it("lists a result for other boxes only while a run may publish, once however often it is made again, the pool's recent ones once on a box upgraded from an older ledger, and learns which format a directory's cache.ts writes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-fresh-"));
    dirs.push(root);
    const paths = depotPaths({ root: path.join(root, "depot"), store: "linked" }, "r");
    const worktree = path.join(root, "wt");
    const ledger = () => (fs.existsSync(paths.ledger) ? JSON.parse(read(paths.pool, "ledger.json")) as Ledger : null);
    const entry = (hex: string) => `.spec-cache/action-${hex.repeat(24)}.json.zst`;
    let clock = Date.now() - 60_000;
    const make = (file: string, body: Buffer) => {
      fs.mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
      fs.writeFileSync(path.join(worktree, `${file}.new`), body);
      fs.renameSync(path.join(worktree, `${file}.new`), path.join(worktree, file));
      const at = new Date(clock += 2000);
      fs.utimesSync(path.join(worktree, file), at, at);
    };
    make(entry("a"), zstdCompressSync(JSON.stringify({ plain: 1 })));
    expect([await harvest(paths, worktree, "linked", null), ledger()]).toEqual([1, null]);
    make(entry("b"), zstdCompressSync(JSON.stringify({ plain: 2 })));
    expect([await harvest(paths, worktree, "linked", "r"), ledger()]).toEqual([1, { ...emptyLedger, reads: { ".spec-cache": "plain" } }]);
    const keyed = (value: number) => zstdCompressSync(`${JSON.stringify({ stage: "action", parts: {} })}\n${JSON.stringify({ keyed: value })}`);
    make(entry("c"), keyed(1));
    expect([await harvest(paths, worktree, "linked", "rw"), await harvest(paths, worktree, "linked", "rw")]).toEqual([1, 0]);
    make(entry("c"), keyed(1234));
    expect([await harvest(paths, worktree, "linked", "rw"), ledger()]).toEqual([1, { ...emptyLedger, fresh: [entry("c")], reads: { ".spec-cache": "keyed" } }]);
    // A box upgraded from a ledger of an older format holds its pool already: it lists the pool's recent entries once.
    fs.writeFileSync(paths.ledger, JSON.stringify({ imported: {}, published: [] }));
    const listed = async () => [await harvest(paths, worktree, "linked", "rw"), [...(ledger()?.fresh ?? [])].sort()];
    expect(await listed()).toEqual([0, [entry("a"), entry("b"), entry("c")]]);
    expect(await listed()).toEqual([0, [entry("a"), entry("b"), entry("c")]]);
  });

  it("is done pulling from the shared store by its deadline though another run holds the exchange, and at once when the run is cancelled", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-pull-"));
    dirs.push(root);
    const depot = { root: path.join(root, "depot"), store: "linked" } as const;
    const want = { depot, repoKey: "r", node: BOX_NODE, packs: { apiUrl: "http://127.0.0.1:9", token: "t", mode: "rw" } as const };
    const nothing = { pulled: 0, pulledBytes: 0, pushed: 0, pushedBytes: 0, rejected: 0, landed: 0, merged: 0, trouble: null };
    let release: () => void = () => undefined;
    const other = withLock(`${depotPaths(depot, "r").ledger}.exchange`, () => new Promise<void>((resolve) => { release = resolve; }));
    await until(() => (fs.existsSync(`${depotPaths(depot, "r").ledger}.exchange`) ? true : undefined), "the other run's exchange to begin");
    const began = Date.now();
    expect([await pullPool(want, new Promise(() => undefined), 300), Date.now() - began < 5_000]).toEqual([nothing, true]);
    const cancelledAt = Date.now();
    expect([await pullPool(want, Promise.resolve(), 8_000), Date.now() - cancelledAt < 4_000]).toEqual([nothing, true]);
    await sleep(Math.max(0, cancelledAt + 8_500 - Date.now()));
    release();
    await other;
  }, 60_000);

  it("clears what a box upgraded from before the depot still holds, the old pnpm store only on a sandbox and once no worktree was installed from it, and prunes the depot's store weekly, never while another job is live or where the store is copied", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-old-"));
    dirs.push(home);
    const state = path.join(home, ".vibestack");
    const worktree = path.join(home, "wt");
    const oldStore = path.join(home, ".local", "share", "pnpm", "store");
    write(state, "state/k/owned", worktree);
    for (const file of ["state/k/setup", "state/k/setup.json", "provisioned/r-0123456789abcdef"]) write(state, file, "x");
    write(oldStore, "v10/files/00/a", "x");
    write(home, ".local/share/pnpm/global-bin", "x");
    write(worktree, "node_modules/.modules.yaml", `layoutVersion: 5\nstoreDir: ${home}/.vibestack-depot/pnpm-store/v10\n`);
    write(worktree, "tools/vibestack/node_modules/.modules.yaml", `storeDir: ${oldStore}/v10\n`);
    const held = () => ["state/k/setup", "state/k/setup.json", "state/k/owned", "provisioned"].filter((file) => fs.existsSync(path.join(state, file)))
      .concat(fs.readdirSync(path.join(home, ".local", "share", "pnpm")));
    forgetOldState(home, state, true);
    expect(held()).toEqual(["state/k/setup.json", "state/k/owned", "global-bin", "store"]);
    write(worktree, "tools/vibestack/node_modules/.modules.yaml", `storeDir: ${home}/.vibestack-depot/pnpm-store/v10\n`);
    // On a VM over ssh the store may be its user's own: it stays.
    forgetOldState(home, state, false);
    expect(held()).toEqual(["state/k/setup.json", "state/k/owned", "global-bin", "store"]);
    forgetOldState(home, state, true);
    expect(held()).toEqual(["state/k/setup.json", "state/k/owned", "global-bin"]);

    const depot = { root: path.join(home, ".vibestack-depot"), store: "linked" } as const;
    write(depot.root, "pnpm-store/v10/files/00/a", "x");
    write(home, "bin/pnpm", `#!/bin/sh\necho "$* in $npm_config_store_dir" >> ${home}/pnpm-calls\n`);
    fs.chmodSync(path.join(home, "bin/pnpm"), 0o755);
    const env = { ...process.env, PATH: `${home}/bin:${process.env.PATH}`, npm_config_store_dir: depotPaths(depot, "r").store };
    const aWeekOn = () => { const at = new Date(Date.now() - 8 * 24 * 60 * 60_000); fs.utimesSync(path.join(depot.root, "pnpm-store-pruned"), at, at); };
    const calls = () => (fs.existsSync(path.join(home, "pnpm-calls")) ? fs.readFileSync(path.join(home, "pnpm-calls"), "utf8").trim().split("\n") : []);
    const pruned = async (changed: Partial<Parameters<typeof upkeep>[0]> = {}) => {
      await upkeep({ depot, repoKey: "r", home, state, alone: () => true, env, ...changed });
      return calls().length;
    };
    expect(await pruned()).toBe(0);
    aWeekOn();
    expect([await pruned({ alone: () => false }), await pruned({ depot: { ...depot, store: "copied" } })]).toEqual([0, 0]);
    expect([await pruned(), await pruned()]).toEqual([1, 1]);
    expect(calls()).toEqual([`store prune in ${depotPaths(depot, "r").store}`]);
  }, 60_000);

  it("keeps the ledger an exchange returned, with the results harvested and the formats learned while it ran", () => {
    const ref = (sha256: string) => ({ sha256, bytes: 1, entries: 1, at: "2026-12-01T00:00:00Z", format: "keyed" as const });
    const before: Ledger = { box: "image", imported: { old: "2026-10-01T00:00:00Z", kept: "2026-12-01T00:00:00Z" }, published: [ref("a"), ref("b")], fresh: ["s/sent", "s/left"], reads: {} };
    const returned: Ledger = { box: "bx_1", imported: { kept: "2026-12-01T00:00:00Z", a: "2026-12-02T00:00:00Z" }, published: [ref("b"), ref("c")], fresh: ["s/left", "s/recalled"], reads: {} };
    const now: Ledger = { ...before, fresh: ["s/sent", "s/left", "s/harvested"], reads: { s: "plain" } };
    expect(ledgerAfter(before, returned, now)).toEqual({ box: "bx_1", imported: returned.imported, published: returned.published, fresh: ["s/left", "s/recalled", "s/harvested"], reads: { s: "plain" } });
    expect(ledgerAfter(emptyLedger, emptyLedger, emptyLedger)).toEqual(emptyLedger);
  });

  it.skipIf(!hasXz)("moves a box to another Node without taking the running one away, and installs nothing twice", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-boot-"));
    dirs.push(home);
    const state = path.join(home, ".vibestack");
    write(state, "node/bin/node", "#!/bin/sh\necho v9.9.8\n");
    write(state, "node/bin/pnpm", "#!/bin/sh\n");
    fs.chmodSync(path.join(state, "node/bin/node"), 0o755);
    const env = { ...process.env, HOME: home, PATH: `${fakeToolchain()}:${process.env.PATH}` };
    const bootstrap = () => spawnSync("bash", [BOOTSTRAP, `v${FAKE_NODE}`, home], { env, encoding: "utf8" });
    const box = () => ({
      runsOn: fs.readlinkSync(path.join(state, "node")),
      whole: [`node-${FAKE_NODE}/bin/node`, `node-${FAKE_NODE}/bin/pnpm`, "node-9.9.8/bin/node"].every((file) => fs.existsSync(path.join(state, file))),
      strays: fs.readdirSync(state).filter((name) => /\.(?:part|next|replaced)-/.test(name)),
      downloads: fs.readFileSync(path.join(home, "curl-calls"), "utf8"),
    });
    const first = bootstrap();
    expect({ status: first.status, out: first.stdout, stderr: first.status === 0 ? "" : first.stderr }).toEqual({ status: 0, out: "ok\n", stderr: "" });
    const after = box();
    expect(after).toEqual({ runsOn: `node-${FAKE_NODE}`, whole: true, strays: [], downloads: "node-9.9.8\n" });
    expect([bootstrap().status, box()]).toEqual([0, after]);
  }, 120_000);
});
