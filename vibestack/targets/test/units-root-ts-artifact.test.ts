import { describe, expect, it } from "vitest";
import { isRootTsArtifact } from "../../units.ts";
describe("isRootTsArtifact", () => {
  it("reads the gen root however its trailing separator is spelled", () => {
    expect(isRootTsArtifact("/proj/gen/", "/proj/gen/model.ts")).toBe(true);
    expect(isRootTsArtifact("/proj/gen", "/proj/gen/model.ts")).toBe(true);
    expect(isRootTsArtifact("/proj/gen/", "/proj/gen/sub/model.ts")).toBe(false);
  });
  it("reads an uppercase extension as the same artifact kind", () => {
    expect(isRootTsArtifact("/proj/gen", "/proj/gen/model.TS")).toBe(true);
    expect(isRootTsArtifact("/proj/gen", "/proj/gen/model.VIBE")).toBe(true);
    expect(isRootTsArtifact("/proj/gen", "/proj/gen/model.json")).toBe(false);
  });
});
