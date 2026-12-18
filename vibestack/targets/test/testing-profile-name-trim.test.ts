import { describe, expect, it } from "vitest";
import { profile, profiles } from "../../testing/profile.ts";

describe("test profile name padding", () => {
  it("reads a profile past its padding", () => {
    expect(profile(" nightly ")).toBe(profiles.nightly);
    expect(profile("normal")).toBe(profiles.normal);
    expect(profile()).toBe(profiles.normal);
  });
  it("still reads no profile for an unknown padded name", () => {
    expect(profile(" weekly ")).toBeUndefined();
  });
});
