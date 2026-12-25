import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// eslint-disable-next-line no-control-regex
export function trustText(value) {
  return String(value).replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\^@-\^_\u007f-\^_]/gu, "").trim();
}

export function trustVersion(value) {
  return trustText(value).replace(/^(?:go|v)/i, "");
}

export function trustTarget(value) {
  return [...new Set(trustText(value).toLowerCase().split(",").map((entry) => trustText(entry)).filter(Boolean))].join(",");
}

export function trustApi(value) {
  return typeof value === "string" ? Number(trustText(value).replace(/_/g, "")) : Number(value);
}

export function trustEnv(env, name) {
  const keys = Object.keys(env).filter((entry) => trustText(entry) === name);
  const key = keys.includes(name) ? name : keys.sort()[0];
  const value = key === undefined ? undefined : env[key];
  return typeof value === "string" ? trustText(value) : value;
}

export function trustBuildEnv(env, androidHome, javaHome, ndkHome) {
  const plain = {};
  for (const [key, value] of Object.entries(env)) {
    const name = trustText(key);
    if (["ANDROID_HOME", "JAVA_HOME", "PATH"].includes(name)) continue;
    plain[key] = value;
  }
  return { ...plain, ANDROID_HOME: androidHome, JAVA_HOME: javaHome, ANDROID_NDK_HOME: ndkHome, GOTOOLCHAIN: "local", PATH: trustEnv(env, "PATH") || "" };
}

/** Build the trust module with host-selected identity and reviewed linker policy.
 * Callers serialize builds to an output path and provide a pinned Go module.
 * A failed tool invocation leaves the previous AAR intact.
 */
export function buildAndroidTrust({
  source,
  output,
  toolchain,
  ldflags,
  env = process.env,
}) {
  const go = trustVersion(toolchain.go);
  const ndk = trustVersion(toolchain.ndk);
  const target = trustTarget(toolchain.target);
  const androidApi = trustApi(toolchain.androidApi);
  const javaPackage = trustText(toolchain.javaPackage);
  const ndkRevision = trustVersion(toolchain.ndkRevision ?? toolchain.ndk);
  ldflags = typeof ldflags === "string" ? trustText(ldflags) : ldflags;
  source = trustText(source);
  output = trustText(output);
  if (
    !/^\d+\.\d+\.\d+$/.test(go) ||
    !/^\d+\.\d+\.\d+$/.test(ndk) ||
    !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+)?$/.test(ndkRevision) ||
    !/^android\/(arm|arm64|386|amd64)(,android\/(arm|arm64|386|amd64))*$/.test(
      target,
    ) ||
    !Number.isInteger(androidApi) ||
    androidApi < 21 ||
    !/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)+$/.test(javaPackage) ||
    typeof ldflags !== "string" ||
    !ldflags.trim()
  )
    throw new Error("Invalid Android trust build policy");
  const androidHome = trustEnv(env, "ANDROID_HOME");
  const javaHome = trustEnv(env, "JAVA_HOME");
  if (!androidHome || !javaHome)
    throw new Error("Android SDK and JDK paths are required");
  source = path.resolve(source);
  output = path.resolve(output);
  const ndkHome = path.join(androidHome, "ndk", ndk);
  const properties = fs.readFileSync(
    path.join(ndkHome, "source.properties"),
    "utf8",
  );
  if (
    !properties
      .split(/\r?\n/)
      .some((line) => trustText(line).replace(/\s+/g, " ") === `Pkg.Revision = ${ndkRevision}`)
  )
    throw new Error(`Android trust build requires NDK ${ndkRevision}`);
  const buildEnv = trustBuildEnv(env, androidHome, javaHome, ndkHome);
  const version = execFileSync("go", ["env", "GOVERSION"], {
    cwd: source,
    env: buildEnv,
    encoding: "utf8",
  });
  const plainVersion = trustText(version);
  if (plainVersion !== `go${go}`)
    throw new Error(`Android trust build requires Go ${go}; got ${version}`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const temporary = fs.mkdtempSync(
    path.join(path.dirname(output), ".android-trust-"),
  );
  try {
    buildEnv.PATH = [
      temporary,
      path.join(javaHome, "bin"),
      trustEnv(env, "PATH") || "",
    ].join(path.delimiter);
    const run = (args) =>
      execFileSync("go", args, {
        cwd: source,
        env: buildEnv,
        stdio: "inherit",
      });
    run([
      "build",
      "-trimpath",
      "-o",
      path.join(temporary, "gobind"),
      "golang.org/x/mobile/cmd/gobind",
    ]);
    const staged = path.join(temporary, "otatrust.aar");
    run([
      "tool",
      "gomobile",
      "bind",
      `-target=${target}`,
      `-androidapi=${androidApi}`,
      `-javapkg=${javaPackage}`,
      "-trimpath",
      `-ldflags=${ldflags}`,
      "-o",
      staged,
      ".",
    ]);
    if (!fs.statSync(staged).isFile() || fs.statSync(staged).size === 0)
      throw new Error("Android trust build produced no AAR");
    fs.renameSync(staged, output);
    return output;
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
