// spec/core/privacy.md, "Story: Publish scrub completion only after durable privacy work"
import { assert, describe, it } from "vitest";
import {
  assertValidScrubResultOrThrow,
  PiiScrubFabricationError,
} from "../src/security/pii-scrub-seam.vibe";

const rulesetVersion = "test-ruleset-1";

function thrownBy(
  fn: () => void,
): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

function assertFabricationErrorWith(
  error: unknown,
  fragment: string,
): void {
  assert.isTrue(error instanceof PiiScrubFabricationError);
  assert.isTrue(
    (error as PiiScrubFabricationError).message.includes(fragment),
  );
}

describe('PII scrub seam validation (spec/core/privacy.md, "Story: Publish scrub completion only after durable privacy work")', () => {
  it("rejects a two-letter span echoed as the first word of its replacement", () => {
    assertFabricationErrorWith(
      thrownBy(() =>
        assertValidScrubResultOrThrow(
          {
            modelId: "test-scrub-model",
            rulesetVersion,
            verdicts: [{ kind: "pii", span: "Al", replacement: "Al Smith" }],
          },
          { rulesetVersion, text: "Meet Al tomorrow", requiredSpans: ["Al"] },
        ),
      ),
      "echoes the raw span",
    );
  });

  it("still accepts a two-letter span whose replacement only shares a word-boundary prefix", () => {
    assert.doesNotThrow(() =>
      assertValidScrubResultOrThrow(
        {
          modelId: "test-scrub-model",
          rulesetVersion,
          verdicts: [{ kind: "pii", span: "Al", replacement: "Alan Turing" }],
        },
        { rulesetVersion, text: "Meet Al tomorrow", requiredSpans: ["Al"] },
      ),
    );
  });

  it("still accepts a two-letter span with an unrelated replacement", () => {
    assert.doesNotThrow(() =>
      assertValidScrubResultOrThrow(
        {
          modelId: "test-scrub-model",
          rulesetVersion,
          verdicts: [{ kind: "pii", span: "Al", replacement: "Mateo Ruiz" }],
        },
        { rulesetVersion, text: "Meet Al tomorrow", requiredSpans: ["Al"] },
      ),
    );
  });

  it("still rejects an exact echo of a two-letter span", () => {
    assertFabricationErrorWith(
      thrownBy(() =>
        assertValidScrubResultOrThrow(
          {
            modelId: "test-scrub-model",
            rulesetVersion,
            verdicts: [{ kind: "pii", span: "Al", replacement: "Al" }],
          },
          { rulesetVersion, text: "Meet Al tomorrow", requiredSpans: ["Al"] },
        ),
      ),
      "echoes the raw span",
    );
  });

  it("still accepts a two-letter span inside a bracketed placeholder", () => {
    assert.doesNotThrow(() =>
      assertValidScrubResultOrThrow(
        {
          modelId: "test-scrub-model",
          rulesetVersion,
          verdicts: [{ kind: "pii", span: "id", replacement: "[id]" }],
        },
        { rulesetVersion, text: "Ward 1 (id A)", requiredSpans: ["id"] },
      ),
    );
  });

  it("accepts adjacent verdicts that together cover a multi-word candidate", () => {
    assert.doesNotThrow(() =>
      assertValidScrubResultOrThrow(
        {
          modelId: "test-scrub-model",
          rulesetVersion,
          verdicts: [
            { kind: "pii", span: "Alice", replacement: "Priya Okafor" },
            { kind: "pii", span: " Smith", replacement: "Okafor" },
          ],
        },
        {
          rulesetVersion,
          text: "Alice Smith is here",
          requiredSpans: ["Alice Smith"],
        },
      ),
    );
  });

  it("still rejects a candidate whose verdicts leave a real gap", () => {
    assertFabricationErrorWith(
      thrownBy(() =>
        assertValidScrubResultOrThrow(
          {
            modelId: "test-scrub-model",
            rulesetVersion,
            verdicts: [
              { kind: "pii", span: "Alice", replacement: "Priya Okafor" },
              { kind: "pii", span: "Smith", replacement: "Okafor" },
            ],
          },
          {
            rulesetVersion,
            text: "Alice Smith is here",
            requiredSpans: ["Alice Smith"],
          },
        ),
      ),
      "received no verdict",
    );
  });

  it("still rejects an uncovered candidate even when a same-word verdict exists elsewhere", () => {
    assertFabricationErrorWith(
      thrownBy(() =>
        assertValidScrubResultOrThrow(
          {
            modelId: "test-scrub-model",
            rulesetVersion,
            verdicts: [
              { kind: "pii", span: "Alice", replacement: "Priya Okafor" },
              { kind: "pii", span: " Smith", replacement: "Okafor" },
            ],
          },
          {
            rulesetVersion,
            text: "Alice Smith and Alice Jones are here",
            requiredSpans: ["Alice Jones"],
          },
        ),
      ),
      "received no verdict",
    );
  });

  it("rejects a two-letter span echoed as a later word of its replacement", () => {
    assertFabricationErrorWith(
      thrownBy(() =>
        assertValidScrubResultOrThrow(
          {
            modelId: "test-scrub-model",
            rulesetVersion,
            verdicts: [{ kind: "pii", span: "Al", replacement: "Mr Al" }],
          },
          { rulesetVersion, text: "Meet Al tomorrow", requiredSpans: ["Al"] },
        ),
      ),
      "echoes the raw span",
    );
  });
});
