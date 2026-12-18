import { expect, test } from "vitest";
import { Button } from "../src/components/Button.tsx";

test("a disabled or loading asChild button refuses an auxiliary click as well as a click", () => {
  for (const props of [{ disabled: true }, { loading: true }]) {
    const element = Button({ asChild: true, ...props, children: "Open" }) as unknown as {
      props: Record<string, unknown>;
    };
    expect(element.props["aria-disabled"]).toBe(true);
    for (const handler of ["onClickCapture", "onAuxClickCapture"]) {
      const refuse = element.props[handler] as (event: { preventDefault(): void; stopPropagation(): void }) => void;
      expect(typeof refuse, handler).toBe("function");
      let prevented = false;
      let stopped = false;
      refuse({ preventDefault: () => { prevented = true; }, stopPropagation: () => { stopped = true; } });
      expect([prevented, stopped], handler).toEqual([true, true]);
    }
  }
});

test("an enabled asChild button installs no click refusal", () => {
  const element = Button({ asChild: true, children: "Open" }) as unknown as { props: Record<string, unknown> };
  expect(element.props.onClickCapture).toBeUndefined();
  expect(element.props.onAuxClickCapture).toBeUndefined();
});
