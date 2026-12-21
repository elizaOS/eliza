import { describe, expect, it } from "vitest";
import { workingSet } from "../project.ts";

describe("working set", () => {
  it("reads memory.stat fields however their lines are ended", () => {
    expect(workingSet(1000, "file 800 \nshmem 0\n")).toBe(200);
    expect(workingSet(1000, "file 800\r\nshmem 100\r\n")).toBe(300);
    expect(workingSet(1000, "anon 200\nfile 800\nshmem 100\n")).toBe(300);
  });

  it("never reports more than the cgroup holds, or a size that is not one", () => {
    expect(workingSet(1000, "file 0\nshmem 5000\n")).toBe(1000);
    expect(workingSet(Number.NaN, "file 0\nshmem 0\n")).toBe(0);
    expect(workingSet(-5, "file 0\nshmem 0\n")).toBe(0);
  });
});
