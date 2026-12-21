import { createElement, isValidElement } from "react";
import { expect, test } from "vitest";
import { Button, type ButtonProps } from "../src/components/Button.tsx";

function renderedProps(props: ButtonProps): Record<string, unknown> {
  const element = Button(props);
  if (!isValidElement(element)) throw new Error("Button did not render an element");
  return element.props as Record<string, unknown>;
}

test("an asChild button keeps the type it was given, and a link gets none", () => {
  expect(renderedProps({ asChild: true, children: createElement("button", null, "Save") }).type).toBe("button");
  expect(renderedProps({ asChild: true, type: "reset", children: createElement("button", null, "Reset") }).type).toBe("reset");
  expect(renderedProps({ asChild: true, children: createElement("a", { href: "#orders" }, "Orders") }).type).toBeUndefined();
  expect(renderedProps({ asChild: true, disabled: true, children: createElement("button", null, "Save") }).disabled).toBe(true);
  expect(renderedProps({ asChild: true, children: createElement("button", null, "Save") }).disabled).toBe(false);
});
