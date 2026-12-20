import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadMachine } from "../machine.ts";

afterEach(() => vi.unstubAllEnvs());

describe("loadMachine homeFiles", () => {
  it("keeps only the home files the config names as paths", () => {
    const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "vs-machine-"));
    try {
      fs.mkdirSync(path.join(configHome, "vibestack"), { recursive: true });
      fs.writeFileSync(
        path.join(configHome, "vibestack", "remote.json"),
        JSON.stringify({ homeFiles: [".npmrc", 42, null, { path: ".gitconfig" }, ".config/vibestack/turbo-cache.json"] }),
      );
      vi.stubEnv("XDG_CONFIG_HOME", configHome);
      expect(loadMachine().homeFiles).toEqual([".npmrc", ".config/vibestack/turbo-cache.json"]);
    } finally {
      fs.rmSync(configHome, { recursive: true, force: true });
    }
  });
});
