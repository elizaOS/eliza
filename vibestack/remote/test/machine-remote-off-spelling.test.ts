import { describe, expect, it } from "vitest";
import { remoteOff } from "../machine.ts";

describe("remoteOff spelling", () => {
  it("honours the off switch however it is spelled", () => {
    for (const value of ["off", " off ", "OFF", "Off", " FALSE ", "No", " 0 "]) {
      expect(remoteOff({ VIBESTACK_REMOTE: value })).toBe(true);
    }
  });

  it("stays on for values that do not say off", () => {
    for (const value of ["on", "1", "true", "yes", ""]) {
      expect(remoteOff({ VIBESTACK_REMOTE: value })).toBe(false);
    }
  });
});
