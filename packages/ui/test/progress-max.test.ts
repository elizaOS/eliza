import { expect, test } from "vitest";
import { Progress } from "../src/components/Progress.tsx";

test("a non-positive or non-finite max falls back to 100", () => {
  for (const max of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
    const element = Progress({ value: 50, max }) as { props: Record<string, unknown> };
    expect(element.props.max).toBe(100);
    expect(element.props.value).toBe(50);
  }
  const over = Progress({ value: Number.POSITIVE_INFINITY, max: 10 }) as { props: Record<string, unknown> };
  expect(over.props.value).toBe(10);
});
