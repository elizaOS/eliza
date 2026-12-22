import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeContractHash } from "../registry.ts";

describe("computeContractHash dot-dot file names", () => {
  it("hashes a contract file whose name only starts with two dots", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "eliza-contract-dotdot-"));
    try {
      fs.writeFileSync(path.join(root, "..foo"), "contract");
      expect(computeContractHash(root, ["..foo"])).toMatch(/^[0-9a-f]{64}$/);
      expect(() => computeContractHash(root, ["../outside"])).toThrow(/escapes project root/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
