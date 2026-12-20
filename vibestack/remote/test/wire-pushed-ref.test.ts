import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";

const state = "a".repeat(40);
const pushed = (ref: string) => JSON.stringify({ n: 1, t: "pushed", state, ref });

describe("decodeToBox pushed ref", () => {
  it("accepts the refs the client pushes and refuses spellings git would reject", () => {
    expect(decodeToBox(pushed("refs/vs/key/incoming/abc-123"))).toEqual({
      n: 1,
      frame: { t: "pushed", state, ref: "refs/vs/key/incoming/abc-123" },
    });
    expect(decodeToBox(pushed("refs/vs/key/early"))).toEqual({
      n: 1,
      frame: { t: "pushed", state, ref: "refs/vs/key/early" },
    });
    for (const ref of [
      "refs/vs/../../heads/main",
      "refs/vs//in",
      "refs/vs/key/.hidden",
      "refs/vs/key/in.lock",
      "refs/vs/key/in.",
      "refs/vs/key/",
    ]) {
      expect(() => decodeToBox(pushed(ref))).toThrow();
    }
  });
});
