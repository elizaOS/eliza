import { describe, expect, it } from "vitest";
import { pack, unpack } from "../../remote/packs.ts";

describe("unpack", () => {
  it("refuses a pack that names one entry twice", () => {
    const entry = { name: "a/.spec-cache/x.json.gz", bytes: Buffer.from("one") };
    expect(unpack(pack([entry])).map((each) => each.name)).toEqual([entry.name]);
    expect(() => unpack(pack([entry, { ...entry, bytes: Buffer.from("two") }]))).toThrow("duplicate pack entry");
  });
});
