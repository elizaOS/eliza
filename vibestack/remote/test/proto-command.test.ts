import { describe, expect, it } from "vitest";
import { mergePresetLayers } from "../presets.ts";
import { parseRemoteProject } from "../project.ts";

describe("a command named __proto__", () => {
  it("survives parsing as an own override", () => {
    const raw = JSON.parse('{"commands":{"__proto__":{"local":true},"build":{"cpus":2}}}') as unknown;
    const parsed = parseRemoteProject(raw, "remote", "strict");
    expect(Object.hasOwn(parsed.commands ?? {}, "__proto__")).toBe(true);
    expect(parsed.commands?.["__proto__"]).toEqual({ local: true });
    expect(Object.keys(parsed.commands ?? {}).sort()).toEqual(["__proto__", "build"]);
  });
  it("survives merging layers, later fields winning", () => {
    const first = JSON.parse('{"commands":{"__proto__":{"local":true,"cpus":2}}}') as { commands: Record<string, { local?: boolean; cpus?: number }> };
    const merged = mergePresetLayers([first, { commands: { build: { cpus: 4 } } }]);
    expect(Object.hasOwn(merged.commands ?? {}, "__proto__")).toBe(true);
    expect(merged.commands?.["__proto__"]).toEqual({ local: true, cpus: 2 });
    expect(merged.commands?.build).toEqual({ cpus: 4 });
  });
});
