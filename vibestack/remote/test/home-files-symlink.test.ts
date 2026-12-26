import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { boxHomeFiles } from "../machine.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-home-files-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("box home files", () => {
  it("sends no file a symlink inside the home points at outside it", () => {
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(root, "secret.txt"), "topsecret\n");
    fs.writeFileSync(path.join(home, "real.txt"), "inside\n");
    fs.symlinkSync(path.join(root, "secret.txt"), path.join(home, ".npmrc"));
    fs.symlinkSync(path.join(home, "real.txt"), path.join(home, "alias.txt"));
    const collected = boxHomeFiles({ homeFiles: [".npmrc", "real.txt", "alias.txt"] }, home);
    expect(collected.map(([name]) => name)).toEqual(["real.txt", "alias.txt"]);
    expect(collected.map(([, bytes]) => bytes.toString())).toEqual(["inside\n", "inside\n"]);
  });
});
