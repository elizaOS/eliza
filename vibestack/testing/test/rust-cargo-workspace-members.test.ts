import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { cargoInputs } from "../../targets/rust-inputs.ts";

test("a workspace member directory is a Cargo input path", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-cargo-"));
  const manifest = path.join(root, "Cargo.toml");
  fs.writeFileSync(manifest, '[workspace]\nmembers = ["crates/a", "../outside", "crates/*"]\n');
  expect(cargoInputs(manifest).paths).toEqual(["crates/a", "../outside"]);
});
