import { assert, describe, it } from "@effect/vitest";
import { computePrefixHashesOrThrow } from "../src/runtime/context-hash.vibe";

type HashablePromptSegment = Parameters<typeof computePrefixHashesOrThrow>[0][number];

describe("context-hash computePrefixHashes hardening", () => {
  it("throws TypeError (UnstableJson) on sparse segment arrays instead of returning sparse undefined slots", () => {
    const sparse: HashablePromptSegment[] = [];
    sparse[0] = { content: "first", stable: true };
    sparse[2] = { content: "third", stable: true };

    let caught: unknown;
    try {
      computePrefixHashesOrThrow(sparse);
    } catch (err) {
      caught = err;
    }
    assert.isTrue(caught instanceof TypeError);
  });

  it("rejects non-string content, non-boolean stable, and non-string id/label instead of coercing", () => {
    const badCases: unknown[] = [
      [{ content: 123 }],
      [{ content: "ok", stable: "false" }],
      [{ content: "ok", id: 42 }],
      [{ content: "ok", label: { bad: true } }],
      [null],
      [[]],
    ];
    for (const segments of badCases) {
      let caught: unknown;
      try {
        computePrefixHashesOrThrow(segments as HashablePromptSegment[]);
      } catch (err) {
        caught = err;
      }
      assert.isTrue(caught instanceof TypeError);
    }
  });

  it("ignores Object.prototype pollution for optional segment fields and rejects getter-backed segment fields without invoking them", () => {
    let reads = 0;
    const getterSeg: Record<string, unknown> = { content: "hello" };
    Object.defineProperty(getterSeg, "id", {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return "spoofed";
      },
    });
    let caught: unknown;
    try {
      computePrefixHashesOrThrow([getterSeg as unknown as HashablePromptSegment]);
    } catch (err) {
      caught = err;
    }
    assert.strictEqual(reads, 0);
    assert.isTrue(caught instanceof TypeError);

    const baseline = computePrefixHashesOrThrow([{ content: "hello" }]);
    Object.defineProperty(Object.prototype, "label", {
      configurable: true,
      writable: true,
      value: "polluted-label",
    });
    try {
      const afterPollute = computePrefixHashesOrThrow([{ content: "hello" }]);
      assert.deepStrictEqual(afterPollute, baseline);
    } finally {
      delete (Object.prototype as Record<string, unknown>).label;
    }
  });

  it("throws TypeError on non-array segments input and produces deterministic hashes for valid segments", () => {
    for (const bad of [null, undefined, "abc", 42, { length: 1 }]) {
      let caught: unknown;
      try {
        computePrefixHashesOrThrow(bad as unknown as HashablePromptSegment[]);
      } catch (err) {
        caught = err;
      }
      assert.isTrue(caught instanceof TypeError);
    }

    const res = computePrefixHashesOrThrow([
      { content: "system", stable: true, id: "s1", label: "sys", metadata: { k: 1 } },
      { content: "user", stable: false },
    ]);
    assert.strictEqual(res.length, 2);
    assert.strictEqual(res[0].index, 0);
    assert.strictEqual(res[1].index, 1);
    assert.notStrictEqual(res[0].hash, res[1].hash);
  });
});
