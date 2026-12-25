import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeContractHash } from "../registry.ts";

describe("computeContractHash file boundaries", () => {
  it("does not let one file's bytes forge a second file entry", () => {
    const forgedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "contract-forged-"));
    const genuineRoot = fs.mkdtempSync(path.join(os.tmpdir(), "contract-genuine-"));
    try {
      fs.writeFileSync(path.join(forgedRoot, "a"), "x\0F:b\0y");
      fs.writeFileSync(path.join(genuineRoot, "a"), "x");
      fs.writeFileSync(path.join(genuineRoot, "b"), "y");
      expect(computeContractHash(forgedRoot, ["a"])).not.toBe(
        computeContractHash(genuineRoot, ["a", "b"]),
      );
    } finally {
      fs.rmSync(forgedRoot, { recursive: true, force: true });
      fs.rmSync(genuineRoot, { recursive: true, force: true });
    }
  });
});
