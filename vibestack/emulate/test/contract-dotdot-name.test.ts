import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeContractHash } from "../registry.ts";

describe("computeContractHash dot-dot-prefixed names", () => {
  it("hashes a file under a directory whose name starts with ..", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-contract-"));
    fs.mkdirSync(path.join(root, "..foo"));
    fs.writeFileSync(path.join(root, "..foo", "file.txt"), "hello");
    expect(computeContractHash(root, ["..foo/file.txt"])).toMatch(/^[0-9a-f]{64}$/);
    expect(() => computeContractHash(root, ["../outside.txt"])).toThrow(/escapes project root/);
  });
});
