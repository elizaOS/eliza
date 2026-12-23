import { describe, expect, it } from "@effect/vitest";
import { taskKey } from "../../memory.ts";

const place = { repo: "/repo", within: "." };

describe("taskKey flag values", () => {
  it("learns a task under its script, not the value of a flag before it", () => {
    expect(taskKey(place, ["node", "pnpm.cjs", "run", "--filter", "pkg", "build"])).toBe("/repo:.#build");
    expect(taskKey(place, ["node", "pnpm.cjs", "--filter", "run", "run", "build"])).toBe("/repo:.#build");
  });

  it("still reads a plain run and a flag in equals form", () => {
    expect(taskKey(place, ["node", "pnpm.cjs", "run", "build"])).toBe("/repo:.#build");
    expect(taskKey(place, ["node", "pnpm.cjs", "run", "--filter=pkg", "build"])).toBe("/repo:.#build");
  });
});
