import { describe, expect, it } from "vitest";
import { BOAT_ON } from "../job.ts";

describe("BOAT_ON", () => {
  it("names only a sandbox state that is on", () => {
    for (const state of ["running", "Ready", " idle ", "provisioned"]) expect(BOAT_ON.test(state)).toBe(true);
    for (const state of ["not-running", "unready", "idle-stopped", "stopped", ""]) expect(BOAT_ON.test(state)).toBe(false);
  });
});
