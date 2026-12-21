import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  parseActionParamsOrThrow,
  toActionParameterValue,
} from "../src/action-parameter-value.vibe";

function norm(value: unknown) {
  return Effect.runSync(toActionParameterValue(value));
}

describe("action-parameter-value normalization hardening", () => {
  it("normalizes sparse array holes to explicit null elements instead of preserving sparse holes", () => {
    const sparse: unknown[] = [];
    sparse[0] = "a";
    sparse[2] = "c";
    const result = norm(sparse) as unknown[];
    assert.strictEqual(result.length, 3);
    assert.isTrue(Object.prototype.hasOwnProperty.call(result, "1"));
    assert.strictEqual(result[1], null);
    assert.deepStrictEqual(result, ["a", null, "c"]);
  });

  it("unwraps boxed String, Number, Boolean, and Date objects without losing values or exposing char-index maps", () => {
    assert.strictEqual(norm(new String("hello")), "hello");
    assert.strictEqual(norm(new String("bad\uD800")), "bad\uFFFD");
    assert.strictEqual(norm(new Number(42)), 42);
    assert.strictEqual(norm(new Boolean(true)), true);
    assert.strictEqual(norm(new Boolean(false)), false);

    const d = new Date("2026-12-21T08:00:00.000Z");
    assert.strictEqual(norm(d), "2026-12-21T08:00:00.000Z");
    assert.isNull(norm(new Date(Number.NaN)));
  });

  it("normalizes lone surrogates in object keys and parsed action parameter names", () => {
    const obj = norm({ ["k\uD800"]: "v\uDC00" }) as Record<string, unknown>;
    assert.isTrue(Object.prototype.hasOwnProperty.call(obj, "k\uFFFD"));
    assert.strictEqual(obj["k\uFFFD"], "v\uFFFD");

    const parsed = parseActionParamsOrThrow({
      ["SEND\uD800"]: { ["to\uDC00"]: "alice\uD800" },
    });
    const sendParams = parsed.get("SEND\uFFFD");
    assert.isDefined(sendParams);
    assert.strictEqual(sendParams!["to\uFFFD"], "alice\uFFFD");
  });

  it("uses prototype valueOf/getTime for boxed wrappers so tampered instance overrides do not execute", () => {
    let calls = 0;
    const boxed = new String("safe");
    Object.defineProperty(boxed, "valueOf", {
      value() {
        calls += 1;
        return "tampered";
      },
    });
    assert.strictEqual(norm(boxed), "safe");
    assert.strictEqual(calls, 0);
  });
});
