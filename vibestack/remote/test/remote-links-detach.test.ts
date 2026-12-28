import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EXIT_UNAVAILABLE } from "../machine.ts";
import { type Link, type ToBox } from "../wire.ts";
import { boxFor, GATE, git, isAck, jobKey, laptopFor, link, owned, read, registerCleanup, runOf, runsLeft, startRun, text, until, write } from "./helpers.ts";

registerCleanup();

describe("run links: detach and followers", () => {
  it.concurrent("runs none of the user's commands for a client that never acknowledged the run", async () => {
    const { home, request, worktree } = boxFor("touch ran", ["touch setup-ran"]);
    const first = await startRun(home, "gate-1", request, false);
    await until(() => first.find("synced"), "synced");
    first.child.kill("SIGKILL");
    await until(() => (fs.existsSync(path.join(home, ".vibestack", "runs")) && runsLeft(home).length === 0 ? true : undefined), "the owner to give up");
    expect(fs.existsSync(path.join(worktree, "setup-ran"))).toBe(false);
    expect(fs.existsSync(path.join(worktree, "ran"))).toBe(false);
  }, 300_000);

  it.concurrent("detaches a check when its client gets SIGTERM, exiting 75 with the run's id; the same command run again, after a commit of the same files, gets every line once and the command's own exit code though its files cannot be fetched, and the next run brings them", async () => {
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

  it.concurrent("runs a detached check anew, on this worktree's files, once another command has moved the box's copy to other files, which leaves it running, whether the check still ran or had finished, and never lands that move here as the check's output", async () => {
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

  it.concurrent("lets a check its client follows go on when another command moves the box's copy to other files, says so, and brings back none of what it then wrote but what it generated, with the next run", async () => {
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

  it.concurrent("shows a command that joins a run only the newest of what the run wrote before it came, and `vsr attach` all of it, both to the run's end with its exit code", async () => {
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

  it.concurrent("lets several clients follow one check, a second start that came before the first one's start frame among them, each from its own place in its output: a client's newer link retires only its own older one, only the starter feeds and ends the command's input, a cancel by one of several only takes that one off, and the check is forgotten when the last of those that may come back for it has its exit by its id, while the same command run again after a client took the exit runs anew", async () => {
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

  it.concurrent("drops a job that waits for its client's files once no client has been there for the lease, and tells the client that comes back for it why", async () => {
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
});
