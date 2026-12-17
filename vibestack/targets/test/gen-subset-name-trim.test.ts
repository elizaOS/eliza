import { describe, expect, it } from "vitest";
import { subsetName } from "../../gen/admits.ts";

describe("subset type name padding", () => {
  it("names the subset type past padding on the predicate and sum", () => {
    expect(subsetName(" isOpen ", " Phase ")).toBe("OpenPhase");
    expect(subsetName("open", "Phase")).toBe("OpenPhase");
    expect(subsetName("isOpen", "Phase")).toBe("OpenPhase");
  });
});
