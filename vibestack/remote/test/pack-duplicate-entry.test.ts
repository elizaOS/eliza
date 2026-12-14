import { describe, expect, it } from "vitest";
import { pack, unpack } from "../packs.ts";

describe("unpack", () => {
  it("refuses a pack that names an entry twice or not at all", () => {
    expect(() =>
      unpack(pack([
        { name: "a.json", bytes: Buffer.from("1") },
        { name: "a.json", bytes: Buffer.from("2") },
      ])),
    ).toThrow('duplicate or empty pack entry: "a.json"');
    expect(() => unpack(pack([{ name: "", bytes: Buffer.from("1") }]))).toThrow("duplicate or empty pack entry");
    expect(unpack(pack([{ name: "a.json", bytes: Buffer.from("1") }])).map((entry) => entry.name)).toEqual(["a.json"]);
  });
});
