import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { largestBoat, suggestLimit, withShellBlock } from "../cli.ts";
import type { RunRecord } from "../wire.ts";

const GB = 1024 ** 3;
const run = (outcome: RunRecord["outcome"], peakGb: number, limitGb = 8) => ({ outcome, peakBytes: peakGb * GB, limitBytes: limitGb * GB });

describe("suggestLimit", () => {
  it("is the p95 RSS peak plus 30%, in whole GB, ignoring cancelled runs", () => {
    expect(suggestLimit([run("exited", 2), run("failed", 3), run("cancelled", 20)], null)).toEqual({ gb: 4, capped: false });
    expect(suggestLimit([run("cancelled", 3)], null)).toBeNull();
  });

  it("counts an oom as a peak at its limit, whatever RSS it reached", () => {
    expect(suggestLimit([run("exited", 2), run("oom", 1, 10)], null)).toEqual({ gb: 13, capped: false });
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
