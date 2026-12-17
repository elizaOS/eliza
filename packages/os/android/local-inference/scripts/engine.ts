// spec/os/build/androidHost.md, "An os module comes from the closed list once, whole or as a subset of its main or androidTest sources, with the os modules it needs"
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function engineText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim()
}

export function engineCommit(value: string): string {
  return engineText(value).toLowerCase()
}

export function enginePath(value: string): string {
  const plain = engineText(value).replace(/\/+$/, "")
  return plain || (engineText(value).startsWith("/") ? "/" : "")
}

function canonicalPath(value: string): string {
  try { return realpathSync(value) } catch { return path.resolve(value) }
}

/** The local-inference module directory these producer scripts belong to. */
export const moduleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The engine pin and toolchain of `engine.lock.json`. */
const parsedLock = JSON.parse(readFileSync(path.join(moduleDir, "engine.lock.json"), "utf8").replace(/^[\s\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]+/gu, "")) as {
  engine: { repository: string; commit: string; ffiInclude: string; library: string };
  toolchain: { ndk: string; cmake: string };
};
export const engineLock = {
  ...parsedLock,
  engine: { ...parsedLock.engine, repository: engineText(parsedLock.engine.repository), commit: engineCommit(parsedLock.engine.commit), ffiInclude: enginePath(parsedLock.engine.ffiInclude), library: enginePath(parsedLock.engine.library) },
  toolchain: { ndk: engineText(parsedLock.toolchain.ndk), cmake: engineText(parsedLock.toolchain.cmake) },
};

/**
 * The consumer's checkout of the pinned elizaOS/llama.cpp fork, named by ELIZA_INFERENCE_ENGINE_DIR;
 * refused when it is absent or at another commit than `engine.lock.json` pins.
 * @throws {Error}
 */
export function engineDir(): string {
  const named = process.env.ELIZA_INFERENCE_ENGINE_DIR === undefined ? undefined : enginePath(process.env.ELIZA_INFERENCE_ENGINE_DIR);
  if (!named) throw new Error("set ELIZA_INFERENCE_ENGINE_DIR to a checkout of the pinned engine (engine.lock.json)");
  const dir = path.resolve(named);
  if (!existsSync(path.join(dir, "tools/omnivoice/CMakeLists.txt"))) throw new Error(`no engine checkout at ${dir}`);
  const head = engineCommit(execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }));
  if (head !== engineLock.engine.commit) throw new Error(`engine checkout is at ${head}; engine.lock.json pins ${engineLock.engine.commit}`);
  return canonicalPath(dir);
}

export function engineBuildCache(engine: string): string {
  const namedRoot = process.env.XDG_CACHE_HOME === undefined ? "" : enginePath(process.env.XDG_CACHE_HOME);
  const root = namedRoot || path.join(os.homedir(), ".cache");
  const checkout = createHash("sha256").update(engineLock.engine.commit).update("\0").update(canonicalPath(enginePath(engine))).digest("hex");
  return path.join(root, "elizavoice-android", checkout);
}
