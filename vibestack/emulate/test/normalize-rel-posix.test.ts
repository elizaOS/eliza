import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeContractHash } from "../registry.ts";

describe("contract file path normalization", () => {
  it("hashes the same file the same however its relative path is padded", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vs-emu-norm-"));
    fs.mkdirSync(path.join(root, "emulators"), { recursive: true });
    fs.writeFileSync(path.join(root, "emulators", "stripe.ts"), "export const v = 1;\n");
    const plain = computeContractHash(root, ["emulators/stripe.ts"]);
    expect(computeContractHash(root, ["././emulators/stripe.ts"])).toBe(plain);
    expect(computeContractHash(root, ["emulators//stripe.ts"])).toBe(plain);
    expect(computeContractHash(root, ["emulators/./stripe.ts"])).toBe(plain);
    expect(computeContractHash(root, ["./emulators/stripe.ts", "emulators/stripe.ts"])).toBe(plain);
  });
});
