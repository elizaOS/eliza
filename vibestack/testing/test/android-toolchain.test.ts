/**
 * The OS test fingerprint and the Android toolchain that actually ran: a run without the toolchain, which skips the
 * Android journeys, is keyed apart from every equipped one; the key changes when a selected tool changes, including the
 * java the stock apksigner launcher finds through PATH, and comes back when the original bytes are restored.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { testInputs } from "../../util.ts";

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
  it("keys the OS test fingerprint to the Android toolchain that actually ran", () => {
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
        fs.writeFileSync(at, `${file}\n`);
      }
    };
    const saved: Record<string, string | undefined> = {
      ANDROID_HOME: process.env.ANDROID_HOME,
      ANDROID_SDK_ROOT: process.env.ANDROID_SDK_ROOT,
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
      delete process.env.JAVA_HOME;
      const searched = process.env.PATH ?? "";
      process.env.PATH = `${bin}${path.delimiter}${searched}`;
      const control = testInputs(controlDir);
      expect(control ?? "").toMatch(HEX);
      // Absent: with no SDK anywhere the OS tests look, they skip the Android journeys, and their result is keyed to
      // that absence, so it stays reusable here and no equipped run reuses it.
      const absent = testInputs(dir);
      expect(absent ?? "").toMatch(HEX);
      expect(testInputs(dir)).toBe(absent);
      // Cold install at the same SDK path: a key of its own, which a warm repeat and a same-path reinstall repeat.
      install();
      process.env.ANDROID_HOME = sdk;
      const cold = testInputs(dir);
      expect(cold ?? "").toMatch(HEX);
      expect(cold).not.toBe(absent);
      expect(testInputs(dir)).toBe(cold);
      expect(testInputs(controlDir)).toBe(control);
      fs.rmSync(sdk, { force: true, recursive: true });
      install();
      expect(testInputs(dir)).toBe(cold);
      // Incomplete: an SDK without the platform JAR skips too, under a key of its own.
      const jar = fs.readFileSync(androidJar);
      fs.rmSync(androidJar);
      const incomplete = testInputs(dir);
      expect(incomplete ?? "").toMatch(HEX);
      expect(new Set([absent, cold, incomplete]).size).toBe(3);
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
