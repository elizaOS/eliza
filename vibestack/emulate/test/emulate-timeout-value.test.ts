import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { runEmulateCommand } from "../cli.ts";

test("emulate start/stop reject a --timeout that is not a plain positive integer", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-timeout-"));
  try {
    for (const raw of ["1000ms", "1.9", "1e3", "0", "-5"]) {
      const errChunks: string[] = [];
      const code = await runEmulateCommand(["start", "--timeout", raw], root, {
        stdout: () => undefined,
        stderr: (chunk) => errChunks.push(chunk),
      });
      expect(code).toBe(2);
      expect(errChunks.join("")).toContain("--timeout must be a positive integer");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
