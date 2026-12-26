import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { cargoWorkspaceMemberDirs } from "../../config.ts";

test("cargoWorkspaceMemberDirs reads a workspace header written with spaces", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-cargo-"));
  try {
    fs.mkdirSync(path.join(root, "crates", "a"), { recursive: true });
    fs.mkdirSync(path.join(root, "crates", "b"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "Cargo.toml"),
      '[ workspace ]\nmembers = ["crates/a", "crates/b"]\nexclude = ["crates/b"]\n',
    );
    expect([...cargoWorkspaceMemberDirs(root)]).toEqual(["crates/a"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
