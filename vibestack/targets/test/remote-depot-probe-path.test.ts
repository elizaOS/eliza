import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { depotRoots } from "../../remote/depot.ts";

describe("depotRoots", () => {
  it("trusts no depot probe that names no absolute root", () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "depot-probe-"));
    const fallback = path.join(state, "depot");
    const probed = path.join(state, "probed");
    fs.mkdirSync(fallback);
    fs.mkdirSync(probed);
    const write = (probe: object) => fs.writeFileSync(path.join(state, "depot.json"), JSON.stringify(probe));
    write({ home: state, root: path.relative(process.cwd(), probed), device: 1, store: "linked" });
    expect(depotRoots(state)).toEqual([fallback]);
    write({ home: state, root: probed, device: -1, store: "linked" });
    expect(depotRoots(state)).toEqual([fallback]);
    write({ home: "relative-home", root: probed, device: 1, store: "linked" });
    expect(depotRoots(state)).toEqual([fallback]);
    write({ home: state, root: probed, device: 1, store: "linked" });
    expect(depotRoots(state)).toEqual([probed, fallback]);
  });
});
