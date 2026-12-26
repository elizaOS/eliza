import { describe, expect, it } from "vitest";
import { programCandidates } from "../box.ts";

describe("command lookup", () => {
  it("looks where the PATH says, from the run's directory", () => {
    expect(programCandidates("tool", "/home/u/wt/sub", "bin:/usr/bin:")).toEqual([
      "/home/u/wt/sub/bin/tool",
      "/usr/bin/tool",
      "/home/u/wt/sub/tool",
    ]);
    expect(programCandidates("./tool", "/home/u/wt/sub", "/usr/bin")).toEqual(["/home/u/wt/sub/tool"]);
    expect(programCandidates("/opt/tool", "/home/u/wt/sub", "/usr/bin")).toEqual(["/opt/tool"]);
  });
});
