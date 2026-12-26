import { expect, test } from "vitest";
import { collectParsedUnique } from "../plain-properties.ts";

test("collectParsedUnique skips a candidate whose parser throws", () => {
  const parse = (input: unknown) => {
    if (input === "bad") throw new Error("invalid candidate");
    return input === undefined ? undefined : { type: input };
  };
  expect(collectParsedUnique(["bad", "good", "good", undefined], parse)).toEqual([{ type: "good" }]);
  expect(collectParsedUnique(["bad"], parse)).toEqual([]);
});
