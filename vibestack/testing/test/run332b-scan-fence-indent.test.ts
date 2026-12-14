import { describe, expect, it } from "vitest";
import { scanSpec } from "../../scan.ts";

describe("scanSpec fence indentation", () => {
  it("a fence indented four spaces neither opens nor closes a fence", () => {
    const kinds = scanSpec(["```", "code", "    ```", "still code", "```", "    ```", "## Story"].join("\n")).map((line) => line.kind);
    expect(kinds).toEqual(["open", "fenced", "fenced", "fenced", "close", "prose", "story"]);
  });
  it("a fence indented up to three spaces still opens and closes", () => {
    const kinds = scanSpec(["  ```", "code", "   ```"].join("\n")).map((line) => line.kind);
    expect(kinds).toEqual(["open", "fenced", "close"]);
  });
});
