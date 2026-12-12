import { createElement } from "react";
import { expect, test } from "vitest";
import { Button } from "../src/components/Button.tsx";

test("a loading link-button refuses click and auxclick alike", () => {
  const element = Button({ asChild: true, loading: true, children: createElement("a", { href: "/next" }, "Next") }) as { props: Record<string, unknown> };
  const prevented: string[] = [];
  const event = { preventDefault: () => prevented.push("prevent"), stopPropagation: () => prevented.push("stop") };
  expect(typeof element.props.onClickCapture).toBe("function");
  expect(typeof element.props.onAuxClickCapture).toBe("function");
  (element.props.onAuxClickCapture as (event: unknown) => void)(event);
  expect(prevented).toEqual(["prevent", "stop"]);
});
