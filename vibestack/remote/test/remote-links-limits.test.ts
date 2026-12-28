import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OLDER_IMAGE } from "../adopt.ts";
import { isLive, type JobState } from "../job.ts";
import { parseRemoteProject, requirementsFor } from "../project.ts";
import { BOX, boxFor, finish, GATE, git, jobKey, onBox, owned, read, registerCleanup, runsLeft, sleep, startRun, text, until, write } from "./helpers.ts";

registerCleanup();

describe("run links: limits and images", () => {
  it.concurrent("renews the box's stay-on command while a job lives, tells its client when the box cannot keep itself on and when it can again, and stops renewing once the job is over", async () => {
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
    await sleep(700);
    expect({ renewals: count(), flags: fs.readFileSync(ticks, "utf8").replaceAll("1", "") }).toEqual({ renewals: after, flags: "" });
  }, 300_000);

  it.concurrent("stops a check at its own timeoutMinutes, counted from the command's start and not while the box was suspended, or once it has written nothing for its own stallMinutes, and says which key lengthens each", async () => {
    const stopped = async (label: string, script: string, limits: Record<string, number>, setup: string[] = []) => {
      const { home, request, worktree } = boxFor(script);
      const project = parseRemoteProject({ setup, include: [], node: process.versions.node, timeoutMinutes: 600, commands: { check: limits } }, "vibestack.json: remote", "strict");
      const runId = `${label}-${path.basename(home)}`;
      const run = await startRun(home, runId, { ...request, script: "check", needs: requirementsFor([project], "check") });
      const exit = await until(() => run.find("exit"), "the exit frame").catch((error: unknown) => {
        const job = path.join(home, ".vibestack", "runs", runId, "job.json");
        if (label === "suspend" && fs.existsSync(job)) {
          const owner = JSON.parse(fs.readFileSync(job, "utf8")) as JobState;
          if (owner.s === "live" && isLive(runId, owner)) process.kill(owner.pid, "SIGCONT");
        }
        throw error;
      });
      run.send({ t: "bye" }, 2);
      await run.closed;
      await until(() => (runsLeft(home).length === 0 ? true : undefined), "the owner to exit and forget the job");
      return { record: exit.frame.t === "exit" && exit.frame.record, out: text(run.frames()), said: text(run.frames(), "err"), late: fs.existsSync(path.join(worktree, "late")) };
    };
    // The box is suspended for 20 s, its runner and command with it, as a stop and resume that keeps its memory does:
    // that time counts towards neither the ceiling (15 s) nor the command's 10 s of sleeps.
    const suspend = `
      set -e
      owner=$(node -p 'require(process.env.HOME + "/.vibestack/runs/" + process.env.VIBESTACK_REMOTE_RUN + "/job.json").pid')
      command=$$
      echo started
      kill -0 "$command"
      (sleep 20; kill -CONT "$owner" || :; kill -CONT "$command" || :) &
      kill -STOP "$owner" "$command"
      for i in 1 2 3 4; do sleep 1; done
      echo finished
    `;
    const [ceiling, stall, prepared, suspended] = await Promise.all([
      stopped("limit", "echo started; sleep 60; touch late", { timeoutMinutes: 0.04 }),
      // It writes for longer than its stall window: output is progress.
      stopped("stall", "for i in 1 2 3 4 5; do echo $i; sleep 0.6; done; sleep 60; touch late", { stallMinutes: 0.05 }),
      // Its setup alone takes longer than its timeoutMinutes, which count from the command's start.
      stopped("late", "echo ran", { timeoutMinutes: 0.08 }, ["sleep 6"]),
      stopped("suspend", suspend, { timeoutMinutes: 0.25 }),
    ]);
    expect(suspended).toMatchObject({ record: { outcome: "exited", exitCode: 0 }, out: "started\nfinished\n" });
    expect(suspended.record && suspended.record.durationMs).toBeGreaterThan(15_000);
    expect(prepared).toMatchObject({ record: { outcome: "exited", exitCode: 0 }, out: "ran\n" });
    expect(ceiling).toMatchObject({ record: { outcome: "cancelled", exitCode: 130 }, late: false });
    expect(ceiling.said).toContain("[remote] timed out after 0 minutes; a longer limit is remote.commands.check.timeoutMinutes, or remote.timeoutMinutes for every command, in vibestack.json");
    expect(stall).toMatchObject({ record: { outcome: "cancelled", exitCode: 130 }, out: "1\n2\n3\n4\n5\n", late: false });
    expect(stall.said).toContain("a longer wait is remote.commands.check.stallMinutes, or remote.stallMinutes for every command, in vibestack.json");
  }, 300_000);

  // CPU time is read from /proc: only a Linux box has it.
  it.runIf(process.platform === "linux").concurrent("keeps a check that computes without writing anything for longer than its stallMinutes", async () => {
    const { home, request } = boxFor("end=$(($(date +%s) + 6)); while [ $(date +%s) -lt $end ]; do :; done; echo computed");
    const project = parseRemoteProject({ setup: [], include: [], node: process.versions.node, commands: { check: { stallMinutes: 0.05 } } }, "vibestack.json: remote", "strict");
    const run = await startRun(home, "busy-1", { ...request, script: "check", needs: requirementsFor([project], "check") });
    const exit = await until(() => run.find("exit"), "the exit frame");
    expect({ record: exit.frame.t === "exit" && exit.frame.record, out: text(run.frames()) }).toMatchObject({ record: { outcome: "exited", exitCode: 0 }, out: "computed\n" });
    run.send({ t: "bye" }, 2);
    await run.closed;
  }, 300_000);

  it.concurrent("reports a command that cannot start as a failed run, and the box stays up", async () => {
    const { home, request } = boxFor("true");
    const first = await startRun(home, "nostart-1", { ...request, argv: ["no-such-program-vsr"] });
    const exit = await until(() => first.find("exit"), "the exit frame");
    expect(exit.frame.t === "exit" && exit.frame.record).toMatchObject({ outcome: "failed", exitCode: 127 });
    first.send({ t: "bye" }, 2);
    await first.closed;
    const args = ["$$", "${VSR_FIXTURE_VARIABLE}", "two words", ""];
    const next = await finish(home, `args-${path.basename(home)}`, { ...request, argv: ["node", "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...args], env: { VSR_FIXTURE_VARIABLE: "expanded" } });
    expect(next.record).toMatchObject({ outcome: "exited", exitCode: 0 });
    expect(JSON.parse(next.out)).toEqual(args);
  }, 300_000);

  it.concurrent("says after each run what the box holds, seals it only when nothing is still writing, and has a box that woke as a copy of it keep the depot, the repository and the provision record while it drops the other worktree, every run and the saved box's claims on the ledger, also when it was stopped midway", async () => {
    const entry = "simulate-0123456789abcdef01234567.json.zst";
    const { home, bare, request, worktree } = boxFor(`mkdir -p .spec-cache && echo s > .spec-cache/${entry}; ${GATE}`, ["touch setup-ran"]);
    const seal = (key: string) => onBox(home, "seal", "bx-a", "r", key, process.versions.node, home);
    const adopt = (name: string) => onBox(home, "adopt", name, "k2");
    const depot = path.join(home, ".vibestack-depot");
    const refs = () => git(bare, "for-each-ref", "--format=%(refname)", "refs/vs/").split("\n").map((ref) => ref.split("/")[2]);
    expect(onBox(home, "adopt", "bx-a", "k")).toEqual({ from: null, removed: [] });

    const first = await startRun(home, "img-1", request);
    await until(() => (fs.existsSync(path.join(worktree, ".spec-cache", entry)) ? true : undefined), "the check to write its result");
    expect(seal("k")).toEqual({ facts: null, busy: 1 });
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
});
