import { expect, it } from "vitest";
import { outlineOf } from "../src/markdown.ts";

it("reads a spec title after leading blank lines", () => {
  const outline = outlineOf(
    "spec/index.md",
    "\n\n# Sample\n\nIntro.\n\n## Story: Pay\n\nBody.\n",
  );
  expect(outline.title).toBe("Sample");
  expect(outline.body).toContain("Intro.");
  expect(outline.body).not.toContain("# Sample");
  expect(outline.stories.map((story) => story.title)).toEqual(["Story: Pay"]);

  const introduced = outlineOf("spec/index.md", "Intro.\n\n# Later\n");
  expect(introduced.title).toBe("");
  expect(introduced.body).toBe("Intro.\n\n# Later\n");

  expect(outlineOf("spec/index.md", "# First\n\nIntro.\n").title).toBe("First");
});
