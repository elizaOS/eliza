import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exampleNames } from "../../selftests/examples.ts";

describe("standalone example names", () => {
  it("lists only directories, not stray files beside them", () => {
    const root = mkdtempSync(join(tmpdir(), "example-names-"));
    const examples = join(root, "vibestack", "examples");
    mkdirSync(join(examples, "order"), { recursive: true });
    mkdirSync(join(examples, "assistant"), { recursive: true });
    writeFileSync(join(examples, "README.md"), "not an example\n");
    writeFileSync(join(examples, ".DS_Store"), "");
    expect(exampleNames(root)).toEqual(["assistant", "order"]);
  });
});
