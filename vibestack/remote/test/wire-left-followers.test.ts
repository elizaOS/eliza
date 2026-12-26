import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../wire.ts";

const frame = (followers: unknown) => JSON.stringify({ t: "left", followers });

describe("wire left", () => {
  it("leaves for no other client the frame does not name", () => {
    expect(decodeFromBox(frame(1))).toMatchObject({ t: "left", followers: 1 });
    expect(decodeFromBox(frame(3))).toMatchObject({ t: "left", followers: 3 });
    for (const followers of [0, -1, 1.5, "1"]) {
      expect(() => decodeFromBox(frame(followers))).toThrow(/bad left/);
    }
  });
});
