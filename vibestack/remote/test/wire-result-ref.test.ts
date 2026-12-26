import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../wire.ts";

const sha = "a".repeat(40);
const frame = (ref: unknown) => JSON.stringify({ n: 1, t: "result", base: sha, result: sha, ref });

describe("wire result ref", () => {
  it("fetches no result under a ref the box never writes", () => {
    expect(decodeFromBox(frame("refs/vs/wt-abc123/out/run-1"))).toEqual({
      n: 1,
      frame: { t: "result", base: sha, result: sha, ref: "refs/vs/wt-abc123/out/run-1" },
    });
    for (const ref of ["refs/heads/main", "x:refs/heads/main", "refs/vs/wt-abc123/in", "", "refs/vs/../out/run-1"]) {
      expect(() => decodeFromBox(frame(ref))).toThrow(/unexpected frame/);
    }
  });
});
