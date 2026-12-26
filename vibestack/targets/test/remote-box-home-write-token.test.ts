import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { boxHomeFiles } from "../../remote/machine.ts";

describe("boxHomeFiles", () => {
  it("sends no cache write token to a box", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "box-home-"));
    const file = path.join(home, ".config", "vibestack", "turbo-cache.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const sent = () => boxHomeFiles({ homeFiles: [".config/vibestack/turbo-cache.json"] }, home);
    fs.writeFileSync(file, JSON.stringify({ apiUrl: "https://cache.example", writeToken: "write-secret" }));
    expect(sent()).toEqual([]);
    fs.writeFileSync(file, JSON.stringify({ apiUrl: "https://cache.example", boxToken: "", writeToken: "write-secret" }));
    expect(sent()).toEqual([]);
    fs.writeFileSync(file, JSON.stringify({ apiUrl: "https://cache.example", boxToken: "box-token", writeToken: "write-secret" }));
    expect(sent().map(([name, bytes]) => [name, bytes.toString()])).toEqual([
      [".config/vibestack/turbo-cache.json", JSON.stringify({ apiUrl: "https://cache.example", boxToken: "box-token" }) + "\n"],
    ]);
  });
});
