import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { specCompanionPaths } from "../../util.ts";

const rootWith = (specCompanions: unknown) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-companions-"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ specCompanions }));
  fs.writeFileSync(path.join(root, "vibestack.json"), "{}");
  return root;
};

describe("specCompanionPaths", () => {
  it("lists a companion named twice for one area once", () => {
    const root = rootWith({ core: ["packages/a", "packages/a", "packages/b"], other: ["packages/c"] });
    expect(specCompanionPaths(root, "core")).toEqual(["packages/a", "packages/b"]);
  });
  it("still refuses a companion claimed by two areas", () => {
    const root = rootWith({ core: ["packages/a"], other: ["packages/a"] });
    expect(() => specCompanionPaths(root, "core")).toThrow(/more than one spec area/);
  });
});
