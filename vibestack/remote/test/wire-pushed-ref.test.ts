import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";

const sha = "a".repeat(40);
const frame = (ref: unknown) => JSON.stringify({ n: 1, t: "pushed", state: sha, ref });

describe("wire pushed ref", () => {
  it("deletes no ref a client never pushes under", () => {
    for (const ref of ["refs/vs/wt-abc123/early", "refs/vs/wt-abc123/incoming/m3k9-1234-ab12cd"]) {
      expect(decodeToBox(frame(ref))).toEqual({ n: 1, frame: { t: "pushed", state: sha, ref } });
    }
    for (const ref of ["refs/vs/wt-abc123/in", "refs/vs/wt-abc123/out/run-1", "refs/vs/../heads/main", "refs/vs/wt-abc123/incoming/", "refs/vs//early", "refs/heads/main"]) {
      expect(() => decodeToBox(frame(ref))).toThrow(/unexpected frame/);
    }
  });
});
