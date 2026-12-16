import { describe, expect, it } from "vitest";
import { parseAppDirResponse } from "../../device.ts";

describe("parseAppDirResponse", () => {
  it("refuses a root holding a control character, plain or JSON", () => {
    expect(parseAppDirResponse("/srv/app\n/srv/other")).toBeUndefined();
    expect(parseAppDirResponse(JSON.stringify({ root: "/srv/app\u0000x" }))).toBeUndefined();
    expect(parseAppDirResponse("/srv/app")).toEqual({ root: "/srv/app" });
  });
  it("drops a name or lang holding a control character", () => {
    expect(parseAppDirResponse(JSON.stringify({ root: "/srv/app", name: "a\nb", lang: "en" }))).toEqual({ root: "/srv/app", lang: "en" });
  });
});
