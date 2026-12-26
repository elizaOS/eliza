import { describe, expect, it } from "vitest";
import { stripCommentsPreservingLines } from "../registry.ts";

describe("python docstring stripping", () => {
  it("strips a bare triple-quoted string after a semicolon, keeping earlier code", () => {
    const lines = stripCommentsPreservingLines(
      [
        'x = 1; """https://api.openai.com/v1"""',
        'y = """https://api.stripe.com"""',
        'z = 2; r"""raw https://api.cohere.com"""',
      ].join("\n"),
      ".py",
    );
    expect(lines[0]).toContain("x = 1;");
    expect(lines[0]).not.toContain("openai");
    // An assigned triple-quoted value is real code and stays scannable.
    expect(lines[1]).toContain("api.stripe.com");
    expect(lines[2]).toContain("z = 2;");
    expect(lines[2]).not.toContain("cohere");
  });
});
