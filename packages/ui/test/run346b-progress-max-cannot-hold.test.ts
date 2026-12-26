import { expect, test } from "vitest";
import { Progress } from "../src/components/Progress.tsx";

test("a progress bar against a max that cannot hold is indeterminate", () => {
  for (const max of [0, -5, Number.POSITIVE_INFINITY]) {
    const element = Progress({ value: 0, max }) as { props: { value: unknown; max: unknown; children: { props: { style?: unknown } } } };
    expect(element.props.value).toBeNull();
    expect(element.props.max).toBe(100);
    expect(element.props.children.props.style).toBeUndefined();
  }
  const nan = Progress({ value: Number.NaN, max: 100 }) as { props: { value: unknown; children: { props: { style?: unknown } } } };
  expect(nan.props.value).toBeNull();
  expect(nan.props.children.props.style).toBeUndefined();
  const held = Progress({ value: 50, max: 200 }) as { props: { value: unknown; children: { props: { style?: { transform: string } } } } };
  expect(held.props.value).toBe(50);
  expect(held.props.children.props.style?.transform).toBe("scaleX(0.25)");
});
