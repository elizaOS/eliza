import { describe, expect, it } from "vitest";
import { imageName } from "../../remote/image.ts";

describe("imageName", () => {
  it("names two saves in one second differently", () => {
    const at = Date.parse("2026-12-17T00:00:00.100Z");
    expect(imageName("repo", at)).not.toBe(imageName("repo", at + 1));
    expect(imageName("repo", at)).toMatch(/^[a-z0-9-]+$/);
    expect(imageName("repo", at).length).toBeLessThanOrEqual(60);
  });
});
