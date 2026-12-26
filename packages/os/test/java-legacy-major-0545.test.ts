import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { javaMajorVersion } from "../android/toolchain.ts";

it("reads a legacy 1.x JDK release as its real major version", () => {
  const home = fs.mkdtempSync(path.join(tmpdir(), "eliza-jdk-"));
  try {
    fs.writeFileSync(path.join(home, "release"), 'JAVA_VERSION="1.8.0_402"\n');
    expect(javaMajorVersion(home)).toBe(8);
    fs.writeFileSync(path.join(home, "release"), 'JAVA_VERSION="21.0.3"\n');
    expect(javaMajorVersion(home)).toBe(21);
    fs.writeFileSync(path.join(home, "release"), 'JAVA_VERSION="17"\n');
    expect(javaMajorVersion(home)).toBe(17);
  } finally {
    fs.rmSync(home, { force: true, recursive: true });
  }
});
