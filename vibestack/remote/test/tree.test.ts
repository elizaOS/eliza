import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { applyDelta, expandInclude, pruneFlags, snapshot } from "../tree.ts";
import { writeFiles } from "./files.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-tree-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always", ...args], { cwd, stdio: "pipe" }).toString().trim();

function repo(name: string, files: Record<string, string>): string {
  const dir = writeFiles(path.join(root, name), files);
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

describe("expandInclude", () => {
  const lib = repo("lib", { "index.ts": "", ".gitignore": ".env\n" });
  fs.writeFileSync(path.join(lib, ".env"), "lib");
  const wt = repo("app", {
    ".gitignore": ".env\n.env.*\ngen/\nnode_modules/\ndist/\n.turbo/\n.spec-cache/\n",
    "package.json": "{}",
    "packages/a/package.json": "{}",
  });
  const write = (file: string) => {
    fs.mkdirSync(path.dirname(path.join(wt, file)), { recursive: true });
    fs.writeFileSync(path.join(wt, file), file);
  };
  ["pnpm-lock.yaml", ".env", "packages/a/.env", "packages/a/.env.local", "gen/model.ts", "packages/a/gen/deep/out.ts",
    "node_modules/pkg/.env", "packages/a/node_modules/.env", "dist/.env", "packages/a/dist/.env.local", ".turbo/cache/a.json", "packages/a/.spec-cache/entry.json",
    "gen/.env", "nested/.env", "nested/gen/x.ts"].forEach(write);
  git(path.join(wt, "nested"), "init", "-q");
  git(path.join(wt, "nested"), "commit", "-q", "--allow-empty", "-m", "init");
  git(wt, "submodule", "add", "-q", lib, "vendor/lib");
  fs.writeFileSync(path.join(wt, "vendor/lib/.env"), "inside the submodule");
  git(wt, "worktree", "add", "-q", "--detach", "trees/second");
  fs.writeFileSync(path.join(wt, "trees/second/.env"), "another worktree");

  it("finds ignored secrets and outputs at any depth, never inside node_modules, nested repositories, worktrees or submodules", () => {
    expect(expandInclude(wt, ["**/.env", "**/.env.*", "gen/**", "**/gen/**"])).toEqual([
      ".env", "gen/.env", "gen/model.ts", "packages/a/.env", "packages/a/.env.local", "packages/a/gen/deep/out.ts",
    ]);
  });

  it("walks caches and build output (.turbo, .spec-cache, dist, gen) only for a glob that names them, and still finds what is tracked there", () => {
    expect(expandInclude(wt, ["**/.env", "**/.env.*"])).toEqual([".env", "packages/a/.env", "packages/a/.env.local"]);
    expect(expandInclude(wt, ["**/.env", "**/dist/.env*"])).toEqual([".env", "dist/.env", "packages/a/.env", "packages/a/dist/.env.local"]);
    expect(expandInclude(wt, ["**/.env", ".turbo/**", "**/.spec-cache/*"])).toEqual([".env", ".turbo/cache/a.json", "packages/a/.env", "packages/a/.spec-cache/entry.json"]);
    git(wt, "add", "-f", "dist/.env");
    try {
      expect(expandInclude(wt, ["**/.env"])).toEqual([".env", "dist/.env", "packages/a/.env"]);
    } finally {
      git(wt, "rm", "-q", "--cached", "dist/.env");
    }
    expect([["**/.env"], ["gen/**", "**/gen/**"], ["**/{dist,gen}/x"], ["packages/*/d*/**"], ["**"]].map((include) => pruneFlags(include).filter((flag) => flag !== "-x"))).toEqual([
      ["node_modules", ".turbo/", ".spec-cache/", "dist/", "gen/"],
      ["node_modules", ".turbo/", ".spec-cache/", "dist/"],
      ["node_modules", ".turbo/", ".spec-cache/"],
      ["node_modules", ".turbo/", ".spec-cache/", "gen/"],
      ["node_modules", ".turbo/", ".spec-cache/", "dist/", "gen/"],
    ]);
  });

  it("matches tracked and untracked inputs too, for the box's setup digest, and reads tracked files inside submodules only when asked", () => {
    expect(expandInclude(wt, ["pnpm-lock.yaml", "package.json", "patches/**"])).toEqual(["package.json", "pnpm-lock.yaml"]);
    expect(expandInclude(wt, [])).toEqual([]);
    expect(expandInclude(wt, ["package.json", "vendor/lib/*"])).toEqual(["package.json"]);
    expect(expandInclude(wt, ["package.json", "vendor/lib/*"], { submodules: true })).toEqual(["package.json", "vendor/lib/index.ts"]);
  });

  it("feeds a snapshot that git add -f accepts", async () => {
    const result = await snapshot({ worktree: wt, indexFile: path.join(root, "index") }, { include: ["**/.env"], maxFileBytes: 1 << 20 });
    expect(git(wt, "ls-tree", "-r", "--name-only", result.tree).split("\n").filter((file) => file.endsWith(".env"))).toEqual([
      ".env", "packages/a/.env",
    ]);
  });
});

describe("applyDelta spare", () => {
  it("refuses a write over a spared output instead of deleting it with its parent directory", async () => {
    const wt = repo("spare-parent", { "out/keep.txt": "keep\n" });
    const base = git(wt, "rev-parse", "HEAD");
    fs.rmSync(path.join(wt, "out"), { recursive: true, force: true });
    fs.writeFileSync(path.join(wt, "out"), "a file where the directory was\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-qm", "file over directory");
    const target = git(wt, "rev-parse", "HEAD");
    git(wt, "checkout", "-q", "-f", base);
    await expect(applyDelta(wt, base, target, "target-wins", undefined, (file) => file === "out/keep.txt"))
      .rejects.toThrow(/spared/);
    expect(fs.readFileSync(path.join(wt, "out/keep.txt"), "utf8")).toBe("keep\n");
  });
});
