import { describe, expect, it } from "vitest";
import { procRssBytes } from "../box.ts";

// A /proc/<pid>/stat line: fields after the comm in parentheses, rss (field 24) at index 21 of those.
const stat = (rss: string) => `42 (node) S ${Array.from({ length: 20 }, () => "0").join(" ")} ${rss} 0 0`;

describe("process resident size reading", () => {
  it("reads no resident bytes a process cannot hold", () => {
    expect(procRssBytes(stat("-12"), 4096)).toBe(0);
    expect(procRssBytes(stat("garbage"), 4096)).toBe(0);
    expect(procRssBytes(stat("1e999"), 4096)).toBe(0);
    expect(procRssBytes(stat("0"), 4096)).toBe(0);
    expect(procRssBytes(stat("2048"), 4096)).toBe(8388608);
    expect(procRssBytes("42 (node (worker)) S " + `${Array.from({ length: 20 }, () => "0").join(" ")} 10 0 0`, 4096)).toBe(40960);
  });
});
