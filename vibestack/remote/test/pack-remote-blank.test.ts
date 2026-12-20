import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { packRemote } from "../machine.ts";

const homeWith = (cache: unknown) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pack-remote-"));
  const file = path.join(home, ".config/vibestack/turbo-cache.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cache));
  return home;
};

describe("packRemote", () => {
  it("offers no shared store for a blank apiUrl or boxToken", () => {
    expect(packRemote({}, homeWith({ apiUrl: "", boxToken: "token" }))).toBeNull();
    expect(packRemote({}, homeWith({ apiUrl: "https://cache.example", boxToken: "  " }))).toBeNull();
    expect(packRemote({}, homeWith({ apiUrl: " https://cache.example ", boxToken: " token " })))
      .toEqual({ apiUrl: "https://cache.example", token: "token", mode: "rw" });
  });
});
