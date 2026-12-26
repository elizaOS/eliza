import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { javaMajorVersion, resolveJavaHome } from "../android/toolchain.ts";

function fakeJdk(version: string): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "eliza-fake-jdk-"));
  fs.writeFileSync(path.join(home, "release"), `JAVA_VERSION="${version}"\n`);
  return home;
}

describe("resolveJavaHome", () => {
  it("accepts a Java 21 home named by JAVA_HOME", () => {
    const home = fakeJdk("21.0.5");
    expect(resolveJavaHome({ JAVA_HOME: home })).toBe(home);
  });

  it("never resolves to a Java home below the Java 21 floor", () => {
    const home = fakeJdk("1.8.0_412");
    const resolved = resolveJavaHome({ JAVA_HOME: home });
    expect(resolved).not.toBe(home);
    if (resolved !== null) expect(javaMajorVersion(resolved)).toBeGreaterThanOrEqual(21);
  });
});
