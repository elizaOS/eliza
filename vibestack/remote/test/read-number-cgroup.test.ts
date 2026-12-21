import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readNumber } from "../box.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-read-number-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const write = (name: string, value: string) => {
  const file = path.join(root, name);
  fs.writeFileSync(file, value);
  return file;
};

describe("cgroup number reading", () => {
  it("reads no limit from a cgroup file that holds no number", () => {
    expect(readNumber(write("empty", ""))).toBeNull();
    expect(readNumber(write("blank", "  \n"))).toBeNull();
    expect(readNumber(write("garbage", "garbage\n"))).toBeNull();
    expect(readNumber(write("negative", "-5\n"))).toBeNull();
    expect(readNumber(write("huge", `${"9".repeat(400)}\n`))).toBeNull();
    expect(readNumber(write("max", "max\n"))).toBeNull();
    expect(readNumber(write("limit", "8589934592\n"))).toBe(8589934592);
    expect(readNumber(write("zero", "0\n"))).toBe(0);
  });
});
