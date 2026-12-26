import { expect, test } from "vitest";
import { Progress } from "../src/components/Progress.tsx";

type Bar = { props: { value: number | null; max: number; children: { props: { style?: { transform: string } } } } };

test("a value or max that is not a usable number draws no false bar", () => {
  const unknown = Progress({ value: Number.NaN }) as unknown as Bar;
  expect(unknown.props.value).toBeNull();
  const zeroMax = Progress({ value: 5, max: 0 }) as unknown as Bar;
  expect(zeroMax.props.max).toBe(100);
  expect(zeroMax.props.children.props.style?.transform).toBe("scaleX(0.05)");
});
