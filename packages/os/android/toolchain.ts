import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const JAVA_MAJOR = 21;
const JVM_ROOT = "/usr/lib/jvm";

export function candidateWritten(value: string): boolean {
  return value.replace(/[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/gu, "").trim().length > 0;
}

function firstExisting(paths: readonly (string | undefined)[]): string | null {
  for (const candidate of paths) {
    if (candidate === undefined) continue;
    const cleaned = candidate.replace(/[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/gu, "").trim();
    if (cleaned !== "" && fs.existsSync(cleaned)) return cleaned;
  }
  return null;
}

export function resolveAndroidSdkRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  return firstExisting([
    env.ANDROID_SDK_ROOT,
    env.ANDROID_HOME,
    path.join(os.homedir(), "Library", "Android", "sdk"),
    path.join(os.homedir(), "Android", "Sdk"),
  ]);
}

export function javaMajorVersion(javaHome: string | null | undefined): number | null {
  if (!javaHome || !fs.existsSync(javaHome)) return null;
  const releaseFile = path.join(javaHome, "release");
  const release = fs.existsSync(releaseFile) ? /JAVA_VERSION="?(\d+)/.exec(fs.readFileSync(releaseFile, "utf8")) : null;
  if (release) return Number.parseInt(release[1], 10);
  const javaBin = path.join(javaHome, "bin", "java");
  if (!fs.existsSync(javaBin)) return null;
  const result = spawnSync(javaBin, ["-version"], { encoding: "utf8" });
  const reported = /version "?(\d+)/.exec(`${result.stderr ?? ""}${result.stdout ?? ""}`);
  return reported ? Number.parseInt(reported[1], 10) : null;
}

export function resolveJavaHome(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [
    env.JAVA_HOME,
    "/opt/homebrew/opt/openjdk@21",
    "/usr/local/opt/openjdk@21",
    "/usr/lib/jvm/temurin-21-jdk-amd64",
    "/usr/lib/jvm/java-21-openjdk-amd64",
    "/usr/lib/jvm/java-21-openjdk",
    ...(fs.existsSync(JVM_ROOT) ? fs.readdirSync(JVM_ROOT).map((name) => path.join(JVM_ROOT, name)) : []),
  ];
  return candidates.find((candidate) => (javaMajorVersion(candidate) ?? 0) >= JAVA_MAJOR) ?? firstExisting(candidates);
}
