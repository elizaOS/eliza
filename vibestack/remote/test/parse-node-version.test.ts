import { describe, expect, it } from "vitest";
import { parseRemoteProject } from "../project.ts";

describe("parseRemoteProject node version", () => {
  it("accepts only the exact spelling of a node version", () => {
    expect(parseRemoteProject({ node: "26.13.1" }, "x", "strict")).toEqual({ node: "26.13.1" });
    expect(() => parseRemoteProject({ node: "026.13.1" }, "x", "strict")).toThrow(/node/);
    expect(() => parseRemoteProject({ node: "26.013.1" }, "x", "strict")).toThrow(/node/);
    expect(() => parseRemoteProject({ node: "26.13.01" }, "x", "lenient")).toThrow(/node/);
  });
});
