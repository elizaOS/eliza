import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadMachine } from "../machine.ts";

afterEach(() => vi.unstubAllEnvs());

function withConfig(content: string) {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "vs-machine-"));
  fs.mkdirSync(path.join(configHome, "vibestack"), { recursive: true });
  fs.writeFileSync(path.join(configHome, "vibestack", "remote.json"), content);
  vi.stubEnv("XDG_CONFIG_HOME", configHome);
  return configHome;
}

describe("loadMachine providers", () => {
  it("keeps only the providers the config names as one", () => {
    const configHome = withConfig(JSON.stringify({
      providers: {
        boat: { kind: "boat" },
        pool: { kind: "ssh", boxes: [{ name: "a", host: "a.example" }, null, { name: "b" }] },
        word: "boat",
        bogus: { kind: "carrier-pigeon", boxes: [] },
        boxless: { kind: "ssh" },
      },
    }));
    try {
      expect(loadMachine().providers).toEqual({
        boat: { kind: "boat" },
        pool: { kind: "ssh", boxes: [{ name: "a", host: "a.example" }] },
      });
    } finally { fs.rmSync(configHome, { recursive: true, force: true }); }
  });

  it("reads a config that names no machine as the default machine", () => {
    const configHome = withConfig("null");
    try {
      expect(loadMachine().providers).toEqual({});
      expect(loadMachine().defaultProvider).toBe("");
    } finally { fs.rmSync(configHome, { recursive: true, force: true }); }
  });
});
