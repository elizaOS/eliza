import { expect, test } from "vitest";
import { EmptyState } from "../src/components/EmptyState.tsx";

function paragraphText(node: unknown): string | undefined {
  if (node === null || typeof node !== "object") return undefined;
  const element = node as { type?: unknown; props?: { children?: unknown } };
  if (element.type === "p") return element.props?.children as string;
  const children = element.props?.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = paragraphText(child);
    if (found !== undefined) return found;
  }
  return undefined;
}

test("an empty state with a blank title still says something", () => {
  expect(paragraphText(EmptyState({ title: "   " }))).toBe("Nothing to show yet");
  expect(paragraphText(EmptyState({ title: "\u200b" }))).toBe("Nothing to show yet");
  expect(paragraphText(EmptyState({ title: "No chats yet" }))).toBe("No chats yet");
});
