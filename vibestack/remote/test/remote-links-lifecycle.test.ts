import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bootId, JOIN_FINISHED_MS, OWED_MS, type JobState, type Lifetime } from "../job.ts";
import { type Link, type RunRequest } from "../wire.ts";
import { BOX, boxFor, GATE, git, jobKey, link, owned, read, records, registerCleanup, runsLeft, sleep, startRun, text, until, write } from "./helpers.ts";

registerCleanup();

describe("run links: lifecycle", () => {
  const hasScopes = process.platform === "linux" && spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--collect", "-p", "MemoryMax=64M", "--", "true"], { stdio: "ignore", timeout: 10_000 }).status === 0;
  it.skipIf(!hasScopes)("empties a failed check's scope while a disconnected sibling run stays attachable", async ({ onTestFinished }) => {
    const { home, request, worktree } = boxFor(`setsid sh -c 'trap "" TERM; echo $$ > service.pid; exec sleep 120' </dev/null >/dev/null 2>&1 & ${GATE}; kill -KILL "$$"`);
    const failedId = `${path.basename(home)}-failed`;
    const siblingId = `${path.basename(home)}-sibling`;
    onTestFinished(() => {
      for (const id of [failedId, siblingId]) {
        spawnSync("systemctl", ["--user", "kill", "--signal=KILL", `vs-${id}.scope`], { stdio: "ignore", timeout: 5000 });
      }
    });
    write(home, `linger/${os.userInfo().username}`, "");
    const env = { VS_LINGER_DIR: path.join(home, "linger") };
    const needs = { ...request.needs, memoryBytes: 128 * 1024 ** 2, reserveBytes: 128 * 1024 ** 2 };
    const failed = await startRun(home, failedId, { ...request, needs }, true, env);
    onTestFinished(() => { failed.child.kill(); });
    const waitFor = async <T>(run: Awaited<ReturnType<typeof startRun>>, step: string, read: () => T | undefined) => {
      try {
        return await until(read, step, 15_000);
      } catch (cause) {
        const frames = run.frames();
        throw new Error(`${step}: ${JSON.stringify({ out: text(frames), err: text(frames, "err"), exit: run.find("exit"), fatal: run.find("fatal") })}`, { cause });
      }
    };

    const pid = await waitFor(failed, "a detached service in the first run", () => {
      const file = path.join(worktree, "service.pid");
      const value = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
      if (!value) return undefined;
      expect(value).toMatch(/^[1-9]\d*$/);
      return Number(value);
    });
    const cgroup = fs.readFileSync(`/proc/${pid}/cgroup`, "utf8").trim().replace(/^0::/, "");
    expect(cgroup.endsWith(`/vs-${failedId}.scope`)).toBe(true);

    const siblingJob = { ...request, needs, job: jobKey("1"), argv: ["sh", "-c", `echo ready; ${GATE.replace("! -f go", "! -f go-sibling")}; echo survived`] };
    const sibling = await startRun(home, siblingId, siblingJob, true, env);
    onTestFinished(() => { sibling.child.kill(); });
    await waitFor(sibling, "the sibling run", () => text(sibling.frames()).includes("ready\n") || undefined);
    sibling.child.kill("SIGKILL");
    await sibling.closed;

    write(worktree, "go", "");
    const exit = await waitFor(failed, "the failed check's exit", () => failed.find("exit"));
    expect(exit.frame.t === "exit" && exit.frame.record.exitCode).toBe(137);
    const events = path.join("/sys/fs/cgroup", cgroup, "cgroup.events");
    expect(fs.existsSync(events) ? fs.readFileSync(events, "utf8") : "populated 0\n").toContain("populated 0\n");

    const attached = await startRun(home, `${siblingId}-attach`, siblingJob, true, env);
    onTestFinished(() => { attached.child.kill(); });
    expect(await waitFor(attached, "reattachment to the sibling", () => attached.lines.find((line) => "t" in line && line.t === "attached"))).toMatchObject({ run: siblingId, phase: "running" });
    write(worktree, "go-sibling", "");
    const result = await waitFor(attached, "the sibling's exit", () => attached.find("exit"));
    expect(result.frame.t === "exit" && result.frame.record.exitCode).toBe(0);
    expect(text(attached.frames())).toBe("ready\nsurvived\n");
    attached.send({ t: "bye" }, 2);
    failed.send({ t: "bye" }, 2);
    await Promise.all([attached.closed, failed.closed]);
  }, 60_000);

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
    const first = await startRun(home, "keep-1", job, true, { VS_LEASE_MS: "1500" });
    await until(() => (text(first.frames()).includes("2\n") ? true : undefined), "output 2");
    first.child.kill("SIGKILL");
    await first.closed;

    await sleep(2000);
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

});
