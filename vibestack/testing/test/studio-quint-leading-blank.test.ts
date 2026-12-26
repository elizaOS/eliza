import { expect, test } from "vitest";
import { itemsOf } from "../../studio/src/markdown.ts";

test("a quint item is trimmed of its leading blank lines", () => {
  expect(itemsOf("Prose.\n\n```quint\n\n\n  val x = 1\n\n```\n")).toEqual([
    { quint: false, text: "Prose." },
    { quint: true, text: "  val x = 1" },
  ]);
});
