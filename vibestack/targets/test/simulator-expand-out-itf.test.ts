import { describe, expect, it } from "vitest";
import { expandOutItf } from "../../simulator.ts";

describe("expandOutItf", () => {
  it("numbers a plain trace file as before", () => {
    expect(expandOutItf("out.itf.json", 1, true)).toBe("out1.itf.json");
    expect(expandOutItf("dir/out", 2, true)).toBe("dir/out2");
    expect(expandOutItf("out-{seq}.itf.json", 3, true)).toBe("out-3.itf.json");
    expect(expandOutItf("out.itf.json", 1, false)).toBe("out.itf.json");
  });
  it("numbers the file, not a dotted directory", () => {
    expect(expandOutItf("traces.v2/out.itf.json", 1, true)).toBe("traces.v2/out1.itf.json");
    expect(expandOutItf("./out.itf.json", 1, true)).toBe("./out1.itf.json");
    expect(expandOutItf(".out.itf.json", 1, true)).toBe(".out1.itf.json");
  });
});
