import { describe, expect, it } from "vitest";
import { sanitizeServiceSlug } from "../runtime.ts";

describe("sanitizeServiceSlug", () => {
  it("keeps a slug-shaped name unchanged", () => {
    expect(sanitizeServiceSlug("foo-bar")).toBe("foo-bar");
    expect(sanitizeServiceSlug("a-b")).toBe("a-b");
  });

  it("gives colliding names distinct slugs", () => {
    expect(sanitizeServiceSlug("Foo Bar")).not.toBe(sanitizeServiceSlug("foo-bar"));
    expect(sanitizeServiceSlug("a/b")).not.toBe(sanitizeServiceSlug("a-b"));
    expect(sanitizeServiceSlug("!!!")).not.toBe(sanitizeServiceSlug("???"));
    expect(sanitizeServiceSlug("Foo Bar")).toBe(sanitizeServiceSlug("Foo Bar"));
  });
});
