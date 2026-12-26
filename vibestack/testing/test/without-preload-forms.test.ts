import { describe, expect, it } from "vitest";
import { withoutPreload } from "../../memory.ts";

describe("withoutPreload", () => {
  it("drops the preload import however NODE_OPTIONS spells it", () => {
    const url = "file:///a/preload.js?dir=x";
    expect(withoutPreload("--import=file:///a/preload.js --max-old-space-size=512", url)).toBe("--max-old-space-size=512");
    expect(withoutPreload("--import file:///a/preload.js --max-old-space-size=512", url)).toBe("--max-old-space-size=512");
    expect(withoutPreload('--import="file:///a/preload.js" --max-old-space-size=512', url)).toBe("--max-old-space-size=512");
    expect(withoutPreload("--import 'file:///a/preload.js' --max-old-space-size=512", url)).toBe("--max-old-space-size=512");
    expect(withoutPreload("--import=file:///a/other.js --max-old-space-size=512", url)).toBe("--import=file:///a/other.js --max-old-space-size=512");
    expect(withoutPreload("--import file:///a/other.js", url)).toBe("--import file:///a/other.js");
  });
});
