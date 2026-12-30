import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EXIT_UNAVAILABLE, findWorktree } from "../machine.ts";
import { boxFor, dirs, git, jobKey, laptopWith, lines, read, registerCleanup, runsLeft, startRun, text, until, write } from "./helpers.ts";

registerCleanup();

describe("run links: env and history", () => {
  it.concurrent("sets what remote.env sets over the shell's, leaves lazy outputs on the box until vsr pull brings them, never over a file edited here, and asks GitHub for a token only when the box fetches origin", async () => {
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
    const baseHead = git(dir, "rev-parse", "HEAD");
    const fastImport = Array.from({ length: 300 }, (_, i) => {
      const msg = `elsewhere ${i + 1}`;
      return `commit refs/heads/elsewhere\ncommitter t <t@example.com> ${1_700_000_000 + i} +0000\ndata ${msg.length}\n${msg}${i === 0 ? `\nfrom ${baseHead}` : ""}\n`;
    }).join("");
    execFileSync("git", ["fast-import", "--quiet"], { cwd: dir, input: fastImport, stdio: ["pipe", "pipe", "pipe"] });
    await vsr(["sh", "-c", "echo latest > gen/traces/v.json"]);
    expect((await vsr(["pull", "gen/traces/v.json"], { GIT_TRACE_PACKET: path.join(laptop, "packets") })).code).toBe(0);
    expect(read(laptop, "packets").split("\n").filter((line) => / have [0-9a-f]{40}/.test(line)).length).toBeLessThan(40);
  }, 300_000);

  it.concurrent("answers runs and cancel from what this machine knows when the worktree has no sandbox or a stopped one, resumes one only to attach, and never creates one", async () => {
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

  it.concurrent("refuses to upload a large history the box lacks, running nothing, until VSR_UPLOAD_HISTORY=1 asks for it, also to a box that holds the history before it", async () => {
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

  it.concurrent("sends only this machine's own commits to a box that fetched a large history from origin, though origin moved past what this machine last fetched, and has the box fetch what origin gained since", async () => {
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

  it.runIf(process.platform === "linux").concurrent("forwards a watched port immediately and skips short-lived non-watch ports", async () => {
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
