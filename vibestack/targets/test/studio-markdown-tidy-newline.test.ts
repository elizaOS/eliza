import { describe, expect, it } from "vitest";
import { textOf } from "../../studio/src/markdown.ts";

describe("tidied outline text", () => {
  const outline = (body: string) =>
    ({ title: "", body: "", counter: 1, stories: [{ id: 1, title: "S", body, origin: "", rules: [] }] }) as never;

  it("ends with one newline however the last body ends", () => {
    expect(textOf(outline("body"), true)).toBe("## S\nbody\n");
    expect(textOf(outline("body\n\n\n"), true)).toBe("## S\nbody\n");
    expect(textOf(outline("body"))).toBe("## S\nbody");
    expect(textOf({ title: "", body: "", counter: 1, stories: [] } as never, true)).toBe("");
  });
});
