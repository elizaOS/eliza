import { describe, expect, it } from "vitest";
import { expandListHelpers } from "../../parse.ts";

describe("expandListHelpers", () => {
  it("expands a list helper whose lambda follows a comment", () => {
    expect(expandListHelpers("pure val ok = xs.every(/* all */ x => x > 0)"))
      .toBe("pure val ok = xs.foldl(true, (std_every_0, x) => std_every_0 and ( x > 0))");
    expect(expandListHelpers("pure val ok = xs.every(x /* each */ => x > 0)"))
      .toBe("pure val ok = xs.foldl(true, (std_every_0, x) => std_every_0 and ( x > 0))");
    expect(expandListHelpers("pure val ok = xs.every(x => x > 0)"))
      .toBe("pure val ok = xs.foldl(true, (std_every_0, x) => std_every_0 and ( x > 0))");
    expect(expandListHelpers("pure val ok = xs.every(positive)"))
      .toBe("pure val ok = xs.foldl(true, (std_every_0, std_x_0) => std_every_0 and (positive(std_x_0)))");
  });
});
