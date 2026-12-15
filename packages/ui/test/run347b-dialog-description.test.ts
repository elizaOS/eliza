import { expect, test } from "vitest";
import { DialogContent, DialogDescription } from "../src/components/Dialog.tsx";

test("a dialog description can name its dialog", () => {
  const element = DialogContent({ children: "body" }) as { props: { children: Array<{ props: Record<string, unknown> }> } };
  const content = element.props.children[1];
  expect(content?.props).not.toHaveProperty("aria-describedby");
  const named = DialogContent({ children: "body", "aria-describedby": "desc-1" }) as typeof element;
  expect(named.props.children[1]?.props["aria-describedby"]).toBe("desc-1");
  const optedOut = DialogContent({ children: "body", "aria-describedby": undefined }) as typeof element;
  expect(optedOut.props.children[1]?.props).toHaveProperty("aria-describedby", undefined);
  const description = DialogDescription({ children: "details" }) as { props: Record<string, unknown> };
  expect(description.props.children).toBe("details");
});
