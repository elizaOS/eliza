import { describe, expect, it } from "vitest";
import { withoutMarkers } from "../../skill-links.ts";

describe("withoutMarkers line endings", () => {
  it("reads a lone carriage return as a line break", () => {
    const marked = "<!-- vibestack:start -->\rhello\r<!-- vibestack:end -->\r";
    expect(withoutMarkers(marked)).toBe("hello");
    expect(withoutMarkers("<!-- vibestack:start -->\r\nhello\r\n<!-- vibestack:end -->")).toBe("hello");
  });
});
