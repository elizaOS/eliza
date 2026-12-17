import { expect, test } from "vitest";
import { plan } from "../variants.ts";

test("stories are planned under a cap that is not a number", () => {
  const found = { package: "@repo/ui", name: "Button", props: [], meta: undefined, manual: undefined, model: undefined, part: false, unlinked: undefined };
  expect(plan(found as never, Number.NaN).stories.length).toBeGreaterThan(0);
  expect(plan(found as never, -1).stories).toEqual([]);
});
