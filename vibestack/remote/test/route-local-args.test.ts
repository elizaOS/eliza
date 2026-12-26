import { describe, expect, it } from "vitest";
import { requirementsFor, route, type Requirements } from "../project.ts";

describe("route local management commands", () => {
  const needs = (script: string | null): Requirements => requirementsFor([], script);
  it("keeps vibestack management local only when vibestack is the program invoked", () => {
    expect(route("pnpm", ["exec", "vibestack", "remote", "enable"], needs)).toEqual({ where: "local" });
    expect(route("vsr", ["node", "vibestack/spec.ts", "remote", "status"], needs)).toEqual({ where: "local" });
    expect(route("vsr", ["vibestack", "device", "--ios"], needs)).toEqual({ where: "local" });
    expect(route("pnpm", ["exec", "echo", "vibestack", "remote"], needs)).toMatchObject({ where: "remote" });
    expect(route("pnpm", ["run", "test", "vibestack", "clean"], needs)).toMatchObject({ where: "remote" });
    expect(route("vsr", ["node", "other.ts", "vibestack", "remote"], needs)).toMatchObject({ where: "remote" });
    expect(route("vsr", ["echo", "vibestack", "worktrees"], needs)).toMatchObject({ where: "remote" });
  });
});
