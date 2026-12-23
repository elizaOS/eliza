import { describe, expect, it } from "@effect/vitest";
import { holdsMarkedBlock } from "../../skill-links.ts";

const block = "<!-- vibestack:start -->\nold\n<!-- vibestack:end -->\n";

describe("holdsMarkedBlock fenced example", () => {
  it("holds no marked block that only a fenced example shows", () => {
    expect(holdsMarkedBlock("```md\n" + block + "```\n")).toBe(false);
    expect(holdsMarkedBlock("~~~md\n" + block + "~~~\n")).toBe(false);
  });

  it("still holds a real marked block, alone or after a fenced example", () => {
    expect(holdsMarkedBlock(block)).toBe(true);
    expect(holdsMarkedBlock("```md\n" + block + "```\n\n" + block)).toBe(true);
    expect(holdsMarkedBlock(undefined)).toBe(false);
  });
});
