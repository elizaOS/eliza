import { describe, expect, it } from "vitest";
import { requirementsFor } from "../project.ts";

describe("requirementsFor env", () => {
  it("copies no variable from the shell that the project sets itself, and copies none twice", () => {
    const needs = requirementsFor([{ env: ["FOO", "FOO=bar", "BAR", "BAR", "toString"] }], null);
    expect(needs.envValues).toEqual({ FOO: "bar" });
    expect(needs.envNames).toEqual(["BAR", "toString"]);
  });
  it("keeps a plain copied variable, whichever order the entries come in", () => {
    expect(requirementsFor([{ env: ["FOO=bar", "FOO"] }], null).envNames).toEqual([]);
    expect(requirementsFor([{ env: ["FOO"] }], null).envNames).toEqual(["FOO"]);
  });
});
