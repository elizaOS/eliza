import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_GUIDANCE, largestBoat, main, stoppedToDelete, suggestLimit, turboPassesChrome, withAgentBlock, withShellBlock } from "../cli.ts";
import type { RunRecord } from "../wire.ts";

const GB = 1024 ** 3;
const run = (outcome: RunRecord["outcome"], peakGb: number, limitGb = 8) => ({ outcome, peakBytes: peakGb * GB, limitBytes: limitGb * GB });

describe("suggestLimit", () => {
  it("includes compressed overflow in the memory suggested for a completed run", () => {
    expect(suggestLimit([{ ...run("exited", 3), swapPeakBytes: 2 * GB }], null)).toEqual({ gb: 7, capped: false });
  });
  it("is the p95 RSS peak plus 30%, in whole GB, ignoring cancelled runs", () => {
    expect(suggestLimit([run("exited", 2), run("failed", 3), run("cancelled", 20)], null)).toEqual({ gb: 4, capped: false });
    expect(suggestLimit([run("cancelled", 3)], null)).toBeNull();
  });

  it("counts an oom as a peak at its limit, whatever RSS it reached", () => {
    expect(suggestLimit([run("exited", 2), run("oom", 1, 10)], null)).toEqual({ gb: 13, capped: false });
  });

  it("learns nothing of a command's need from a run killed because the runs together filled the box", () => {
    const crowded = { ...run("oom", 3, 14), oomCause: "slice" as const };
    const own = { ...run("oom", 6, 6), oomCause: "limit" as const };
    expect([suggestLimit([crowded], null), suggestLimit([run("exited", 2), crowded], null), suggestLimit([own, crowded], null)])
      .toEqual([null, { gb: 3, capped: false }, { gb: 8, capped: false }]);
  });

  it("never suggests more than 90% of the largest box, and says so", () => {
    expect(suggestLimit([run("oom", 15, 16)], 16 * GB)).toEqual({ gb: 14, capped: true });
    expect(suggestLimit([run("exited", 10)], 16 * GB)).toEqual({ gb: 13, capped: false });
  });
});

describe("largestBoat", () => {
  it("is the largest type the plan offers within maxType", () => {
    expect(largestBoat(["small", "default", "large"])?.type).toBe("large");
    expect(largestBoat(["small", "default", "large", "xlarge"], "default")?.type).toBe("default");
    expect(largestBoat([], "large")).toBeNull();
  });
});

describe("the shim", () => {
  it("keeps a command that turned remote runs off here, and the pnpm it starts through a task runner that drops VIBESTACK_REMOTE", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-shim-"));
    try {
      const shims = path.join(home, "shims");
      const real = path.join(home, "real");
      const repo = path.join(home, "repo");
      for (const dir of [shims, real, path.join(repo, ".git")]) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(repo, ".git", "vibestack-remote.json"), "{}");
      fs.writeFileSync(path.join(home, "cli.sh"), "echo remote \"$@\"\n");
      const shim = fs.readFileSync(path.join(import.meta.dirname, "..", "shim.sh"), "utf8").replaceAll("__NODE__", "/bin/sh").replaceAll("__CLI__", path.join(home, "cli.sh"));
      fs.writeFileSync(path.join(shims, "pnpm"), shim, { mode: 0o755 });
      fs.writeFileSync(path.join(real, "pnpm"), `#!/bin/sh\nif [ "$1" = outer ]; then exec env -u VIBESTACK_REMOTE pnpm inner; fi\necho here "$@"\n`, { mode: 0o755 });
      const pnpm = (env: Record<string, string>) => spawnSync(path.join(shims, "pnpm"), ["outer"], { cwd: repo, env: { HOME: home, PATH: `${shims}:${real}:/usr/bin:/bin`, ...env }, encoding: "utf8" }).stdout.trim();
      const marked = { PATH: `/vibestack-remote-off:${shims}:${real}:/usr/bin:/bin` };
      expect([pnpm({ VIBESTACK_REMOTE: "off" }), pnpm({}), pnpm(marked), pnpm({ ...marked, VIBESTACK_REMOTE: "on" })])
        .toEqual(["here inner", "remote exec pnpm outer", "here inner", "remote exec pnpm outer"]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("turboPassesChrome", () => {
  it("says when a strict turbo.json would keep the box's browser from the page explores it starts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-turbo-"));
    try {
      const with_ = (config: unknown) => { fs.writeFileSync(path.join(dir, "turbo.json"), JSON.stringify(config)); return turboPassesChrome(dir); };
      expect([turboPassesChrome(dir), with_({ globalPassThroughEnv: ["QUINT_HOME"] }), with_({ globalPassThroughEnv: ["QUINT_HOME", "CHROME"] }), with_({ envMode: "loose" }), with_({})])
        .toEqual([true, false, true, true, false]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stoppedToDelete", () => {
  it("deletes stopped vibestack sandboxes whose worktree is gone or that stayed stopped past the window, and never a running one or another tool's", () => {
    const HOUR = 3_600_000;
    const now = 100 * HOUR;
    const box = (name: string, state: string, stoppedHoursAgo?: number, detail = `vs wt ${name}`) =>
      ({ name, state, detail, ...(stoppedHoursAgo === undefined ? {} : { stoppedAt: now - stoppedHoursAgo * HOUR }) });
    const boxes = [box("old", "stopped", 30), box("recent", "stopped", 2), box("gone", "stopped", 1), box("running", "running"), box("idle", "idle"),
      box("mine", "stopped", 99, "my own sandbox"), box("unknown-age", "stopped")];
    const worktrees: Record<string, string> = { gone: "/w/removed", recent: "/w/live" };
    const picked = stoppedToDelete(boxes, (id) => worktrees[id], (worktree) => worktree === "/w/live", now, 24 * HOUR).map((b) => b.name);
    expect(picked).toEqual(["old", "gone"]);
  });
});

describe("withAgentBlock", () => {
  it("tells every agent once, after its own instructions, never to turn the boxes off, and replaces what an older client told it", () => {
    const once = withAgentBlock("# my rules\n");
    const older = once.replace(AGENT_GUIDANCE, AGENT_GUIDANCE.replace(/\n- [\s\S]*\n<!--/, "\n- older advice\n<!--"));
    expect([once.startsWith("# my rules\n<!-- >>> vibestack remote >>> -->"), withAgentBlock(once), withAgentBlock(older), once.includes("Never set `VIBESTACK_REMOTE=off`")])
      .toEqual([true, once, once, true]);
  });
});

describe("withShellBlock", () => {
  it("sends pnpm to the shim in zsh and bash even when a command puts another Node's bin first, and writes its block once", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-shell-"));
    try {
      const bin = path.join(home, ".local/bin");
      const nvm = path.join(home, "nvm/bin");
      for (const [dir, says] of [[bin, "shim"], [nvm, "nvm"]] as const) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "pnpm"), `#!/bin/sh\necho ${says} "$@"\n`, { mode: 0o755 });
      }
      const once = withShellBlock("export KEEP=1", bin);
      expect([withShellBlock(once, bin), once.startsWith("export KEEP=1\n"), once.split("vibestack remote >>>").length]).toEqual([once, true, 2]);
      fs.writeFileSync(path.join(home, ".zshenv"), once);
      fs.writeFileSync(path.join(home, ".bash_profile"), once);
      const env = { HOME: home, PATH: "/usr/bin:/bin" };
      // zsh is checked where it is installed (macOS, this repository's agents); bash everywhere, CI included.
      const shells = [["zsh", "-c"], ["zsh", "-lc"], ["bash", "-lc"]].filter(([shell]) => spawnSync("sh", ["-c", `command -v ${shell}`]).status === 0);
      expect(shells.map(([shell]) => shell)).toContain("bash");
      const said = (shell: string, flag: string) => spawnSync(shell, [flag, `export PATH="${nvm}:$PATH"; pnpm run x`], { env, encoding: "utf8" }).stdout.trim();
      expect(shells.map(([shell, flag]) => said(shell!, flag!))).toEqual(shells.map(() => "shim run x"));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("setup", () => {
  it("makes a shim it rewrites executable again", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-setup-"));
    const bin = path.join(home, "bin");
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ["vibestack-remote", "pnpm", "npx", "pnpx", "vsr"]) {
      fs.writeFileSync(path.join(bin, name), "# vibestack remote shim\n", { mode: 0o644 });
      fs.chmodSync(path.join(bin, name), 0o644);
    }
    const saved = { ...process.env };
    Object.assign(process.env, { HOME: home, XDG_DATA_HOME: path.join(home, "share"), VIBESTACK_BIN_DIR: bin, SHELL: "/bin/sh", PATH: "/usr/bin:/bin" });
    try {
      expect(await main(["setup"], home)).toBe(0);
      for (const name of ["vibestack-remote", "pnpm", "npx", "pnpx", "vsr"]) {
        expect(fs.statSync(path.join(bin, name)).mode & 0o111, name).not.toBe(0);
      }
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
