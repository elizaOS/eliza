/**
 * The OS test fingerprint and the Android toolchain that actually ran: a run without the toolchain, which skips the
 * Android journeys, is keyed apart from every equipped one; the key changes when a selected tool changes, including the
 * java the stock apksigner launcher finds through PATH, and comes back when the original bytes are restored.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { androidToolchainIdentity } from "../../installed.ts";
import { readSpecs } from "../../parse.ts";
import { exec } from "../../run.ts";
import { packageManager, testInputs, testReceipt } from "../../util.ts";
import { tests } from "../check.ts";
import { javaMajorVersion } from "../../../packages/os/android/toolchain.ts";

const root = path.resolve(import.meta.dirname, "../../..");
const HEX = /^[0-9a-f]{64}$/;
const SUCCEEDS = "#!/bin/sh\nexit 0\n";

function fixture(directory: string, name: string) {
  const dir = path.join(import.meta.dirname, ".cache", directory);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.cpSync(path.join(import.meta.dirname, "fixture/good"), dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name }) + "\n");
  fs.copyFileSync(path.join(root, "pnpm-lock.yaml"), path.join(dir, "pnpm-lock.yaml"));
  return dir;
}

function jdk(home: string, release: string) {
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(home, "release"), release);
  for (const name of ["java", "javac", "keytool"]) fs.writeFileSync(path.join(bin, name), SUCCEEDS, { mode: 0o755 });
  return bin;
}

describe("Android toolchain fingerprints", () => {
  it("keys the OS test fingerprint to the Android toolchain that actually ran", async () => {
    const dir = fixture("android-toolchain", "@elizaos/os");
    const controlDir = fixture("android-toolchain-control", "android-toolchain-control");
    const home = fs.mkdtempSync(path.join(tmpdir(), "vibestack-home-"));
    const javaHome = path.join(home, "jdk");
    const bin = jdk(javaHome, 'JAVA_VERSION="21"\n');
    const release = path.join(javaHome, "release");
    const otherBin = jdk(path.join(home, "other-jdk"), 'JAVA_VERSION="25"\n');
    const launcherBin = path.join(home, "launcher");
    fs.mkdirSync(launcherBin);
    fs.writeFileSync(path.join(launcherBin, "java"), "#!/bin/sh\nexit 71\n", { mode: 0o755 });
    const sdk = path.join(home, "sdk");
    const apksigner = path.join(sdk, "build-tools", "36.0.0", "apksigner");
    const androidJar = path.join(sdk, "platforms", "android-36", "android.jar");
    const install = () => {
      for (const file of [
        ...["aapt", "aapt2", "apksigner", "zipalign", "lib/apksigner.jar"].map((tool) => path.join("build-tools", "36.0.0", tool)),
        path.join("platforms", "android-36", "android.jar"),
      ]) {
        const at = path.join(sdk, file);
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.writeFileSync(at, at === apksigner ? SUCCEEDS : `${file}\n`, { mode: file.endsWith(".jar") ? 0o644 : 0o755 });
      }
    };
    const saved: Record<string, string | undefined> = {
      ANDROID_HOME: process.env.ANDROID_HOME,
      ANDROID_SDK_ROOT: process.env.ANDROID_SDK_ROOT,
      CI: process.env.CI,
      JAVA_HOME: process.env.JAVA_HOME,
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      QUINT_HOME: process.env.QUINT_HOME,
    };
    try {
      // Keep the evaluator where it was, so moving HOME below cannot hide it.
      process.env.QUINT_HOME = process.env.QUINT_HOME ?? path.join(homedir(), ".quint");
      process.env.HOME = home;
      delete process.env.ANDROID_HOME;
      delete process.env.ANDROID_SDK_ROOT;
      delete process.env.CI;
      delete process.env.JAVA_HOME;
      const searched = process.env.PATH ?? "";
      process.env.PATH = `${bin}${path.delimiter}${searched}`;
      const control = testInputs(controlDir);
      expect(control ?? "").toMatch(HEX);
      const story = "Story: Install a verified update once";
      const cited = `spec/os/update/updater.md, ${JSON.stringify(story)}`;
      const apkPreflight = path.join(root, "packages/os/test/support/android-tools.ts");
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@elizaos/os", type: "module", scripts: { test: "vitest run" } }));
      fs.rmSync(path.join(dir, "src"), { recursive: true, force: true });
      fs.symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "dir");
      fs.mkdirSync(path.join(dir, "test"));
      fs.writeFileSync(path.join(dir, "test/eligibility.test.ts"), `
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { androidTools } from ${JSON.stringify(apkPreflight)};
const selected = androidTools();
it('Runs the portable suite (${cited})', () => expect(selected.kind).toBe(process.env.ANDROID_HOME ? "present" : "missing"));
it.skipIf(selected.kind === "missing")('Runs the Android journey (${cited})', () => {
  if (selected.kind === "present") expect(() => execFileSync(selected.apksigner, ["--version"])).not.toThrow();
});
`);
      const specs = readSpecs(root, undefined, "os").filter((spec) => spec.name === "os__update__updater");
      const stage = () => tests(dir, "", specs, (_, run) => run());
      const runPackage = async () => {
        const { SPEC_TESTS: _, ...env } = process.env;
        const result = await exec(packageManager(dir).name, ["run", "test"], dir, env);
        expect([result.status, result.stopped], result.stdout + result.stderr).toEqual([0, undefined]);
      };
      // Absent: with no SDK anywhere the OS tests look, they skip the Android journeys, and their result is keyed to
      // that absence, so it stays reusable here and no equipped run reuses it.
      const absent = testInputs(dir);
      expect(absent ?? "").toMatch(HEX);
      expect(testInputs(dir)).toBe(absent);
      const portable = (await stage()).at(-1);
      expect(portable?.slice(0, 3), portable?.[3]).toEqual([true, "tests", "pass"]);
      const receipt = testReceipt(dir);
      expect(fs.existsSync(receipt)).toBe(false);
      await runPackage();
      expect(JSON.parse(fs.readFileSync(receipt, "utf8"))).toEqual({ fingerprint: absent });
      expect((await stage()).at(-1)?.[2]).toBe("pass: the test runner recorded success for these inputs");
      process.env.CI = "true";
      const enforced = (await stage()).at(-1);
      expect(enforced?.slice(0, 3), enforced?.[3]).toEqual([false, "tests", "fail"]);
      expect(enforced?.[3]).toContain("CI runs the Android journeys: no Android SDK");
      expect(fs.existsSync(receipt)).toBe(false);
      delete process.env.CI;
      // Cold install at the same SDK path: a key of its own, which a warm repeat and a same-path reinstall repeat.
      install();
      process.env.ANDROID_HOME = sdk;
      const cold = testInputs(dir);
      expect(cold ?? "").toMatch(HEX);
      expect(cold).not.toBe(absent);
      expect(testInputs(dir)).toBe(cold);
      expect(testInputs(controlDir)).toBe(control);
      const equippedTools = androidToolchainIdentity();
      expect(equippedTools ?? "").toMatch(HEX);
      process.env.CI = "true";
      expect(androidToolchainIdentity()).toBe(equippedTools);
      const ci = testInputs(dir);
      expect(ci ?? "").toMatch(HEX);
      expect(ci).not.toBe(cold);
      const equipped = (await stage()).at(-1);
      expect(equipped?.slice(0, 3), equipped?.[3]).toEqual([true, "tests", "pass"]);
      expect(fs.existsSync(receipt)).toBe(false);
      await runPackage();
      expect(JSON.parse(fs.readFileSync(receipt, "utf8"))).toEqual({ fingerprint: ci });
      expect((await stage()).at(-1)?.[2]).toBe("pass: the test runner recorded success for these inputs");
      fs.chmodSync(apksigner, 0o644);
      const unrunnable = (await stage()).at(-1);
      expect(unrunnable?.slice(0, 3), unrunnable?.[3]).toEqual([false, "tests", "fail"]);
      expect(unrunnable?.[3]).toContain("EACCES");
      expect(fs.existsSync(receipt)).toBe(false);
      fs.chmodSync(apksigner, 0o755);
      expect(testInputs(dir)).toBe(ci);
      delete process.env.CI;
      expect(testInputs(dir)).toBe(cold);
      fs.rmSync(sdk, { force: true, recursive: true });
      install();
      expect(testInputs(dir)).toBe(cold);
      // Incomplete: an SDK without the platform JAR skips too, under a key of its own.
      const jar = fs.readFileSync(androidJar);
      fs.rmSync(androidJar);
      const incomplete = testInputs(dir);
      expect(incomplete ?? "").toMatch(HEX);
      expect(new Set([absent, cold, incomplete]).size).toBe(3);
      process.env.CI = "true";
      expect(testInputs(dir)).toBeUndefined();
      delete process.env.CI;
      fs.writeFileSync(androidJar, jar);
      expect(testInputs(dir)).toBe(cold);
      // Replacement: a failing apksigner is another toolchain, and restoring its bytes is the cold one again.
      const signer = fs.readFileSync(apksigner);
      fs.writeFileSync(apksigner, "#!/bin/sh\nexit 71\n");
      const replaced = testInputs(dir);
      expect(replaced ?? "").toMatch(HEX);
      expect(new Set([absent, cold, incomplete, replaced]).size).toBe(4);
      fs.writeFileSync(apksigner, signer);
      expect(testInputs(dir)).toBe(cold);
      const javac = path.join(bin, "javac");
      fs.writeFileSync(javac, "#!/bin/sh\nexit 127\n");
      expect(testInputs(dir)).not.toBe(cold);
      fs.writeFileSync(javac, SUCCEEDS);
      expect(testInputs(dir)).toBe(cold);
      // The java apksigner finds through PATH: with JAVA_HOME and every SDK file unchanged, another JDK first on PATH is
      // another toolchain, and a launcher outside any JDK cannot be named, so nothing is recorded or reused under it.
      process.env.JAVA_HOME = javaHome;
      expect(testInputs(dir)).toBe(cold);
      process.env.PATH = `${otherBin}${path.delimiter}${bin}${path.delimiter}${searched}`;
      const otherJava = testInputs(dir);
      expect(otherJava ?? "").toMatch(HEX);
      expect(new Set([absent, cold, incomplete, replaced, otherJava]).size).toBe(5);
      process.env.PATH = `${launcherBin}${path.delimiter}${bin}${path.delimiter}${searched}`;
      expect(testInputs(dir)).toBeUndefined();
      process.env.PATH = `${bin}${path.delimiter}${searched}`;
      expect(testInputs(dir)).toBe(cold);
      delete process.env.JAVA_HOME;
      fs.rmSync(release);
      expect(testInputs(dir)).toBeUndefined();
      fs.writeFileSync(release, 'JAVA_VERSION="21"\n');
      expect(testInputs(dir)).toBe(cold);
      // Removal: with the SDK gone, the result is keyed to its absence again.
      fs.rmSync(sdk, { force: true, recursive: true });
      expect(testInputs(dir)).toBe(absent);
      expect(testInputs(controlDir)).toBe(control);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(home, { force: true, recursive: true });
    }
  });
});

describe("javaMajorVersion", () => {
  it("reads legacy 1.x releases as their real major version", () => {
    const home = fs.mkdtempSync(path.join(tmpdir(), "vibestack-java-"));
    try {
      fs.writeFileSync(path.join(home, "release"), 'JAVA_VERSION="1.8.0_402"\n');
      expect(javaMajorVersion(home)).toBe(8);
      fs.writeFileSync(path.join(home, "release"), 'JAVA_VERSION="21.0.1"\n');
      expect(javaMajorVersion(home)).toBe(21);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
