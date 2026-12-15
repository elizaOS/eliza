import { expect, test } from "vitest";
import { DialogContent } from "../src/components/Dialog.tsx";

function closeLabelOf(node: unknown): unknown {
  if (typeof node !== "object" || node === null) return undefined;
  const props = (node as { props?: Record<string, unknown> }).props;
  if (props && "aria-label" in props) return props["aria-label"];
  const children = props?.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = closeLabelOf(child);
    if (found !== undefined) return found;
  }
  return undefined;
}

test("a blank close label still names the button", () => {
  expect(closeLabelOf(DialogContent({ closeLabel: " ", children: null }))).toBe("Close");
  expect(closeLabelOf(DialogContent({ closeLabel: "\u200b", children: null }))).toBe("Close");
  expect(closeLabelOf(DialogContent({ closeLabel: "Dismiss", children: null }))).toBe("Dismiss");
});
