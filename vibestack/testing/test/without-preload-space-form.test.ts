import { describe, expect, it } from "vitest";
import { withoutPreload } from "../../memory.ts";

describe("withoutPreload", () => {
  const url = "file:///proj/vibestack/memory-preload.ts?dir=/proj";
  it("removes the space-separated import form", () => {
    expect(withoutPreload("--import /proj/vibestack/memory-preload.ts --trace-warnings", url)).toBe("--trace-warnings");
    expect(withoutPreload("--import=/proj/vibestack/memory-preload.ts --trace-warnings", url)).toBe("--trace-warnings");
  });
  it("keeps another module's import", () => {
    expect(withoutPreload("--import /other/preload.ts --trace-warnings", url)).toBe("--import /other/preload.ts --trace-warnings");
  });
});
