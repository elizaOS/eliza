import { describe, expect, it } from "vitest";
import { matchesPathGlob } from "../server.ts";

describe("matchesPathGlob", () => {
  it("lets a trailing /** match the parent path itself", () => {
    expect(matchesPathGlob("/api/**", "/api")).toBe(true);
    expect(matchesPathGlob("/api/**", "/api/")).toBe(true);
    expect(matchesPathGlob("/api/**", "/api/items/1")).toBe(true);
    expect(matchesPathGlob("/api/**", "/apix")).toBe(false);
    expect(matchesPathGlob("/api/**/items", "/api/items")).toBe(true);
  });
});
