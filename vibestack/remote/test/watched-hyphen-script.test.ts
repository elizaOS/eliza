import { describe, expect, it } from "vitest";
import { requirementsFor } from "../project.ts";

describe("requirementsFor watched script names", () => {
  it("watches a dev server however its script name is joined", () => {
    for (const script of ["dev-server", "start-server", "watch-build", "dev:server"]) {
      const needs = requirementsFor([], script);
      expect(needs.watch).toBe(true);
      expect(needs.lifetime.kind).toBe("service");
    }
    for (const script of ["build", "devtools", "predev"]) {
      expect(requirementsFor([], script).watch).toBe(false);
    }
  });
});
