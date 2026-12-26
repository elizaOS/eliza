import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { jobKey as jobKeyOf } from "../client.ts";
import { findWorktree } from "../machine.ts";
import { admitsRun, BOX_NODE, heldByRuns, oomAdvice, parseRemoteProject, requirementsFor, route, scriptOf, spareLimit, type Requirements } from "../project.ts";
import { applyDelta, planDelta, safePath, snapshot } from "../tree.ts";
import { decodeFromBox, decodeToBox, encode, lineReader, type RunRequest } from "../wire.ts";
import { dirs, git, jobKey, opts, read, registerCleanup, repo, write } from "./helpers.ts";

registerCleanup();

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

const GB = 1024 ** 3;

describe("admitsRun", () => {
  const box = { total: 28 * GB, overdue: false };
  it("starts a run alone, and one that fits beside what runs", () => {
    expect(admitsRun({ ...box, held: 0, bytes: 40 * GB, running: 0, ahead: undefined })).toBe(true);
    expect(admitsRun({ ...box, held: 20 * GB, bytes: 8 * GB, running: 1, ahead: undefined })).toBe(true);
    expect(admitsRun({ ...box, held: 20 * GB, bytes: 9 * GB, running: 1, ahead: undefined })).toBe(false);
  });
  it("keeps room for the run that has waited longest, so small runs do not pass a large one forever", () => {
    expect(admitsRun({ ...box, held: 4 * GB, bytes: 4 * GB, running: 1, ahead: 24 * GB })).toBe(false);
    expect(admitsRun({ ...box, held: 0, bytes: 2 * GB, running: 0, ahead: 24 * GB })).toBe(true);
    expect(admitsRun({ ...box, held: 0, bytes: 8 * GB, running: 0, ahead: 24 * GB })).toBe(false);
  });
  it("starts an overdue run only when none waits ahead of it", () => {
    expect(admitsRun({ ...box, overdue: true, held: 26 * GB, bytes: 8 * GB, running: 2, ahead: undefined })).toBe(true);
    expect(admitsRun({ ...box, overdue: true, held: 26 * GB, bytes: 8 * GB, running: 2, ahead: 4 * GB })).toBe(false);
  });
});

describe("heldByRuns", () => {
  it("takes each run as its reservation or what it holds, whichever is more, and never less than the slice holds", () => {
    expect(heldByRuns([{ reserved: 2 * GB, holds: 10 * GB }, { reserved: 4 * GB, holds: 1 * GB }], 0) / GB).toBe(14);
    expect(heldByRuns([{ reserved: 2 * GB, holds: 1 * GB }], 9 * GB) / GB).toBe(9);
    expect(heldByRuns([], 0)).toBe(0);
  });
});

describe("oomAdvice", () => {
  const base = { command: "check", limitBytes: 14 * GB, requestedBytes: 6 * GB, boxBytes: 16 * GB, key: "remote.commands.check.memoryGb" };
  it("asks nothing of a run the slice killed, fewer tasks of one that used the whole box, and a larger reservation of one squeezed to what it asked", () => {
    expect(oomAdvice({ ...base, cause: "slice" })).toMatch(/together filled the memory they share .* under its own 14\.0 GB limit$/);
    expect(oomAdvice({ ...base, cause: "limit" })).toMatch(/used all 14\.0 GB a run may have on this box .* run fewer of its tasks/);
    expect(oomAdvice({ ...base, cause: "limit", limitBytes: 6 * GB })).toMatch(/hit its 6\.0 GB limit while other runs held the rest .* raise remote\.commands\.check\.memoryGb/);
    expect(oomAdvice({ ...base, cause: "limit", limitBytes: 10.8 * GB, boxBytes: 32 * GB })).toMatch(/hit its 10\.8 GB limit while other runs held the rest/);
    expect(oomAdvice({ ...base, limitBytes: 6 * GB })).toMatch(/hit its 6\.0 GB limit/);
    expect(oomAdvice(base)).toMatch(/used all 14\.0 GB/);
    for (const cause of ["slice", "limit", undefined] as const) expect(oomAdvice({ ...base, cause })).not.toMatch(/plan/);
  });
});

describe("spareLimit", () => {
  it("gives a run what the box can spare beside the other runs' reservations, never less than it asked for or more than the ceiling", () => {
    expect([spareLimit(8 * GB, 14 * GB, 0), spareLimit(8 * GB, 28 * GB, 0), spareLimit(8 * GB, 14 * GB, 10 * GB), spareLimit(20 * GB, 14 * GB, 0), spareLimit(2 * GB, 14 * GB, 4 * GB)].map((b) => b / GB))
      .toEqual([14, 28, 8, 14, 10]);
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

  it("replays no line when a line handler throws", () => {
    const seen: string[] = [];
    const feed = lineReader((line) => {
      seen.push(line);
      if (line === "boom") throw new Error("handler failed");
    });
    expect(() => feed("first\nboom\n")).toThrow("handler failed");
    feed("third\n");
    expect(seen).toEqual(["first", "boom", "third"]);
    // A line after the throwing one in the same chunk is delivered in that
    // chunk, not held until another chunk arrives.
    const suffix: string[] = [];
    const feedSuffix = lineReader((line) => {
      suffix.push(line);
      if (line === "boom") throw new Error("handler failed");
    });
    expect(() => feedSuffix("boom\nsecond\n")).toThrow("handler failed");
    expect(suffix).toEqual(["boom", "second"]);
  });
});
