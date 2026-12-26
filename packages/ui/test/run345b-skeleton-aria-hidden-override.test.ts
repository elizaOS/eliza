import { expect, test } from "vitest";
import { Skeleton } from "../src/components/Skeleton.tsx";

test("a skeleton placeholder stays hidden beside a caller aria-hidden", () => {
  const element = Skeleton({ "aria-hidden": false }) as { props: Record<string, unknown> };
  expect(element.props["aria-hidden"]).toBe(true);
});
