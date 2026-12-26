import { expect, test } from "vitest";
import { cnFor } from "../src/lib/cn.ts";

test("a class group listed as an array of names merges as one group", () => {
  const cn = cnFor({ text: ["sm", "lg"] });
  expect(cn("text-sm", "text-lg")).toBe("text-lg");
});
