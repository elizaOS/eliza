import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeStamps } from "../../toolchain.ts";

describe("decodeStamps", () => {
  it("decodes no stamp whose name leaves its directory", () => {
    expect(decodeStamps([["/repo/pkg", [["../outside.txt", "s"]]]])).toBeUndefined();
    expect(decodeStamps([["/repo/pkg", [["sub/file.txt", "s"]]]])).toBeUndefined();
    expect(decodeStamps([["/repo/pkg", [["file.txt", "s"]]]])).toEqual([[path.join("/repo/pkg", "file.txt"), "s"]]);
  });
});
