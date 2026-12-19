import { spawnSync } from "node:child_process";
import path from "node:path";
import type { Model } from "../../gen.ts";
import { emitPythonOwner } from "../../gen/python.ts";
import { emitRustOwner } from "../../gen/rust.ts";
import type { Spec } from "../../parse.ts";
import { makeTestOwnerConfig, writeEmittedFiles } from "./_helpers.ts";

export function emitAndPrepareRustRoot(
  root: string,
  specs: Spec[],
  models: Map<string, Model>,
  needed: readonly string[],
  namespace: string,
): string {
  const emitted = emitRustOwner({
    root,
    ownerDir: root,
    namespace,
    owner: makeTestOwnerConfig("rust", "cargo", "cargo"),
    specs,
    models,
    needed,
  });
  const genDir = path.join(root, "gen");
  writeEmittedFiles(genDir, emitted.files);
  return genDir;
}

export function emitAndRunPythonScript(
  root: string,
  specs: Spec[],
  models: Map<string, Model>,
  needed: readonly string[],
  namespace: string,
  script: string,
  extraArgs: string[],
  errorLabel: string,
): string {
  const emitted = emitPythonOwner({
    root,
    ownerDir: root,
    namespace,
    owner: makeTestOwnerConfig("python", "pyright", "pytest"),
    specs,
    models,
    needed,
  });
  writeEmittedFiles(path.join(root, "gen"), emitted.files);
  const r = spawnSync("python3", ["-c", script, ...extraArgs], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PYTHONPATH: root, PYTHONDONTWRITEBYTECODE: "1" },
  });
  if (r.status !== 0) {
    throw new Error(`${errorLabel} (exit ${r.status}):\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
  }
  return r.stdout;
}
