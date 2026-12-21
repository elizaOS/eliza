import { expect, test } from "vitest";
import { wireValue } from "../plain-properties.ts";

test("dates and regexps wire to a value that names them, not {}", () => {
  expect(wireValue(new Date(0))).toBe("1970-01-01T00:00:00.000Z");
  expect(wireValue(new Date(Number.NaN))).toBeNull();
  expect(wireValue(/ab+c/gi)).toBe("/ab+c/gi");
  expect(wireValue({ at: new Date(86_400_000), re: /x/y })).toEqual({
    at: "1970-01-02T00:00:00.000Z",
    re: "/x/y",
  });
});
