import { describe, expect, it } from "vitest";
import { pack, unpack } from "../../remote/packs.ts";

describe("packs", () => {
  it("refuses a pack naming one entry twice", () => {
    const entry = { name: "slug/a.json.gz", bytes: new Uint8Array([1]) };
    expect(() => unpack(pack([entry, { ...entry, bytes: new Uint8Array([2]) }]))).toThrow("duplicate pack entry");
    expect(unpack(pack([entry, { name: "slug/b.json.gz", bytes: new Uint8Array([2]) }])).map(({ name }) => name)).toEqual(["slug/a.json.gz", "slug/b.json.gz"]);
  });
});
