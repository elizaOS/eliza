import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { solverCandidates } from "../../toolchain.ts";

describe("the bundled solver a proof runs", () => {
  it("prefers the exact tested Z3 versions over longer version names that merely contain them", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "vibestack-solver-"));
    try {
      const dafny = path.join(root, "dafny");
      fs.writeFileSync(dafny, "");
      const bin = path.join(root, "z3", "bin");
      fs.mkdirSync(bin, { recursive: true });
      for (const name of ["z3-14.12.10", "z3-4.12.1", "z3-14.8.5", "z3-4.8.5"]) {
        fs.writeFileSync(path.join(bin, name), "");
      }
      const bundled = solverCandidates(dafny).filter((file) => file.startsWith(bin));
      expect(bundled.map((file) => path.basename(file))).toEqual([
        "z3-4.12.1",
        "z3-4.8.5",
        "z3-14.12.10",
        "z3-14.8.5",
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("holds the tested-version preference across both bundled directories", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "vibestack-solver-"));
    try {
      const dafny = path.join(root, "dafny");
      fs.writeFileSync(dafny, "");
      const bin = path.join(root, "z3", "bin");
      const libexecBin = path.join(root, "libexec", "z3", "bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.mkdirSync(libexecBin, { recursive: true });
      for (const name of ["z3-14.12.10", "z3-4.8.5"]) {
        fs.writeFileSync(path.join(bin, name), "");
      }
      fs.writeFileSync(path.join(libexecBin, "z3-4.12.1"), "");
      const bundled = solverCandidates(dafny).filter((file) => file.startsWith(root));
      expect(bundled).toEqual([
        path.join(libexecBin, "z3-4.12.1"),
        path.join(bin, "z3-4.8.5"),
        path.join(bin, "z3-14.12.10"),
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
