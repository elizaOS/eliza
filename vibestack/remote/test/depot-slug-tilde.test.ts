import { describe, expect, it } from "vitest";
import { dirOfSlug, slugOf } from "../depot.ts";

describe("depot slug", () => {
  it("names different directories differently when a part holds a tilde", () => {
    expect(slugOf("a~b/.spec-cache")).not.toBe(slugOf("a/b/.spec-cache"));
    expect(dirOfSlug(slugOf("a~b/.spec-cache"))).toBe("a~b/.spec-cache");
    expect(dirOfSlug(slugOf("a/b/.spec-cache"))).toBe("a/b/.spec-cache");
  });
  it("round-trips percent spellings and plain slugs as before", () => {
    for (const dir of ["a%b/.spec-cache", "a%7Eb/.spec-cache", "~/.spec-cache", "a/~b/.spec-cache", "pkg/.spec-cache/sub"]) {
      expect(dirOfSlug(slugOf(dir))).toBe(dir);
    }
    expect(slugOf("pkg/.spec-cache")).toBe("pkg~.spec-cache");
    expect(dirOfSlug("pkg~.spec-cache")).toBe("pkg/.spec-cache");
    expect(dirOfSlug("..~.spec-cache")).toBeNull();
  });
});
