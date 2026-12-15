import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readCargoPackageName } from "../../util.ts";

const nameOf = (toml: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-cargo-"));
  const file = path.join(dir, "Cargo.toml");
  fs.writeFileSync(file, toml);
  return readCargoPackageName(file);
};

describe("readCargoPackageName", () => {
  it("reads the name under a spaced or quoted [package] header", () => {
    expect(nameOf('[ package ]\nname = "my-crate"\n')).toBe("my_crate");
    expect(nameOf('["package"]\n"name" = "my-crate"\n')).toBe("my_crate");
  });
  it("does not treat a differently-cased table as [package]", () => {
    expect(nameOf('[Package]\nname = "not-a-crate"\n')).toBeUndefined();
    expect(nameOf('[package]\nname = "my-crate"\n[dependencies]\nname = "other"\n')).toBe("my_crate");
  });
});
