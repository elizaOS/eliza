import { describe, expect, it } from "vitest";
import { mergePresetLayers } from "../../remote/presets.ts";

describe("preset limits", () => {
  it("merges from the positive limits listed", () => {
    expect(mergePresetLayers([{ memoryGb: -2, cpus: Number.NaN }, { memoryGb: 4 }])).toEqual({ memoryGb: 4 });
    expect(mergePresetLayers([{ cpus: 2 }, { cpus: 8 }]).cpus).toBe(8);
  });
});
