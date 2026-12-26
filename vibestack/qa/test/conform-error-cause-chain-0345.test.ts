import { expect, it } from "vitest";
import { errorText } from "../../conform-worker.ts";

it("names the cause behind a conformance failure", () => {
  expect(errorText(new Error("could not save counterexample", {
    cause: new Error("disk full"),
  }))).toBe("could not save counterexample (cause: disk full)");
  expect(errorText(new Error("plain failure"))).toBe("plain failure");

  const outer = new Error("outer");
  const inner = new Error("inner", { cause: outer });
  Object.defineProperty(outer, "cause", { value: inner });
  expect(errorText(outer)).toBe("outer (cause: inner)");
});
