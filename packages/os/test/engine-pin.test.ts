// spec/os/build/androidHost.md, "An os module comes from the closed list once, whole or as a subset of its main or androidTest sources, with the os modules it needs"
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { assertPinnedCheckout } from "../android/local-inference/scripts/engine.ts";

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

it("The pinned engine checkout is refused while it carries uncommitted changes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "engine-pin-"));
  mkdirSync(path.join(dir, "tools/omnivoice"), { recursive: true });
  writeFileSync(path.join(dir, "tools/omnivoice/CMakeLists.txt"), "cmake_minimum_required(VERSION 3.0)\n");
  git(dir, "init", "--quiet");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "Test");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "pin");
  const pin = git(dir, "rev-parse", "HEAD");

  expect(() => assertPinnedCheckout(dir, pin)).not.toThrow();

  writeFileSync(path.join(dir, "tools/omnivoice/CMakeLists.txt"), "edited\n");
  expect(() => assertPinnedCheckout(dir, pin)).toThrow(/uncommitted changes/);
  git(dir, "checkout", "--", ".");

  writeFileSync(path.join(dir, "tools/omnivoice/local.h"), "#pragma once\n");
  expect(() => assertPinnedCheckout(dir, pin)).toThrow(/uncommitted changes/);
});
