import { describe, expect, it } from "vitest";
import { parseExplore } from "../../config.ts";

describe("parseExplore page", () => {
  it("refuses a page that leaves the owner directory however it is spelled", () => {
    for (const page of ["../secret.html", "..\\secret.html", "sub\\..\\..\\secret.html", "/etc/passwd", "C:\\secret.html"])
      expect(() => parseExplore({ page }, "explore", "test")).toThrow(/stay within/);
  });
  it("reads a windows-spelled page inside the owner directory", () => {
    expect(parseExplore({ page: "sub\\page.html" }, "explore", "test").page).toBe("sub/page.html");
    expect(parseExplore({ page: "page.html" }, "explore", "test").page).toBe("page.html");
  });
});
