import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boxCache } from "../packs.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const home = (cache: unknown) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-boxcache-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, ".config", "vibestack"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".config", "vibestack", "turbo-cache.json"), JSON.stringify(cache));
  return dir;
};

describe("boxCache", () => {
  it("lets no blank box token shadow the write token beside it", () => {
    expect(boxCache(home({ apiUrl: "https://cache.example", boxToken: "  ", writeToken: "writer" })))
      .toEqual({ apiUrl: "https://cache.example", token: "writer", role: "write" });
    expect(boxCache(home({ apiUrl: "https://cache.example", boxToken: "boxer", writeToken: "writer" })))
      .toEqual({ apiUrl: "https://cache.example", token: "boxer", role: "box" });
  });
  it("names no cache a blank field does not name", () => {
    expect(boxCache(home({ apiUrl: "  ", boxToken: "boxer" }))).toBeNull();
    expect(boxCache(home({ apiUrl: "https://cache.example", boxToken: "", writeToken: " " }))).toBeNull();
  });
});
