import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { digest } from "../machine.ts";
import { type Requirements } from "../project.ts";
import { BOX, boxFor, dirs, FAKE_NODE, fakeToolchain, finish, git, hasXz, jobKey, lines, read, registerCleanup, runsLeft, startRun, text, until, withServer, write } from "./helpers.ts";

registerCleanup();

describe("run links: outputs and setup", () => {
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
    const stallPidFile = path.join(home, "stalled-fetch.pid");
    const stallScript = path.join(home, "stalled-fetch.sh");
    write(home, "stalled-fetch.sh", `#!/bin/sh\necho $$ > "${stallPidFile}"\nexec sleep 6071\n`);
    fs.chmodSync(stallScript, 0o755);
    write(home, ".gitconfig", `[url "ext::${stallScript}"]\n\tinsteadOf = https://example.test/acme/stalled\n[protocol "ext"]\n\tallow = always\n`);
    const ahead = commit("ahead.txt");
    const stalled = await startRun(home, "origin-3", { ...request, origin: "https://example.test/acme/stalled", upstream: ahead, state: ahead, tree: git(dir, "rev-parse", `${ahead}^{tree}`), job: jobKey(digest("origin-3", 32)) });
    await until(() => stalled.find("ask-token"), "the box to ask for a token");
    stalled.send({ t: "token", token: null }, 2);
    const fetchingPid = () => {
      try {
        const pid = Number(fs.readFileSync(stallPidFile, "utf8").trim());
        if (!Number.isSafeInteger(pid) || pid <= 0) return null;
        process.kill(pid, 0);
        return pid;
      } catch { return null; }
    };
    await until(() => fetchingPid() ?? undefined, "the fetch to start");
    stalled.send({ t: "signal", name: "SIGINT" }, 3);
    const cancelled = await until(() => stalled.find("exit"), "the cancelled run's exit");
    expect([cancelled.frame.t === "exit" && cancelled.frame.record.outcome, stalled.find("need")]).toEqual(["cancelled", undefined]);
    await until(() => (fetchingPid() === null ? true : undefined), "the stalled fetch to end");
    stalled.send({ t: "bye" }, 4);
    await stalled.closed;
  }, 300_000);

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
    let env: NodeJS.ProcessEnv = {};
    const next = async (id: string, setup: string[], provision: string, expected: string[], start?: string[]) => {
      const done = await finish(home, id, { ...request, state, needs: needs(setup, provision.includes(" ") ? [provision] : [says(provision)], start) }, env);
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
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-yarn-"));
    dirs.push(bin);
    write(bin, "yarn", `#!/bin/sh\necho "I $*" >> ${log}\n`);
    fs.chmodSync(path.join(bin, "yarn"), 0o755);
    env = { PATH: `${bin}:${process.env.PATH}` };
    const yarnInstall = "yarn install --frozen-lockfile";
    await next("setup-18", [yarnInstall, says("B")], dafny, ["I install --frozen-lockfile", "B"]);
    state = advance({ "src/a.ts": "3\n" });
    await next("setup-19", [yarnInstall, says("B")], dafny, ["B"]);
    state = advance({ "pnpm-lock.yaml": "v3\n" });
    await next("setup-20", [yarnInstall, says("B")], dafny, ["I install --frozen-lockfile", "B", "D"]);
    // With no step after it to answer for the other inputs, the install itself does.
    await next("setup-21", [yarnInstall], dafny, ["I install --frozen-lockfile"]);
    state = advance({ "src/a.ts": "4\n" });
    await next("setup-22", [yarnInstall], dafny, ["I install --frozen-lockfile"]);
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
});
