import { describe, expect, it } from "vitest";
import { insideRoot } from "../generate.ts";

describe("insideRoot", () => {
  it("counts a dot-dot-named directory inside its root", () => {
    expect(insideRoot(["/root"], "/root/..foo/x.ts")).toBe(true);
    expect(insideRoot(["/root"], "/root/src/x.ts")).toBe(true);
    expect(insideRoot(["/root"], "/outside/x.ts")).toBe(false);
  });
});
