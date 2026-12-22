import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { saveJsonAtomic } from "../server.ts";

describe("saveJsonAtomic", () => {
  it("throws instead of writing invalid JSON for unserializable data", () => {
    const dir = mkdtempSync(join(tmpdir(), "vibestack-savejson-"));
    const file = join(dir, "state.json");
    writeFileSync(file, "{\"ok\":true}\n");
    expect(() => saveJsonAtomic(file, undefined)).toThrow(TypeError);
    expect(() => saveJsonAtomic(file, () => 1)).toThrow(TypeError);
    expect(readFileSync(file, "utf8")).toBe("{\"ok\":true}\n");
  });

  it("still writes serializable data", () => {
    const dir = mkdtempSync(join(tmpdir(), "vibestack-savejson-"));
    const file = join(dir, "state.json");
    saveJsonAtomic(file, { ok: true });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ok: true });
  });
});
