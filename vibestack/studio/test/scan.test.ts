import { expect, test } from "vitest";
import { scanSpec } from "../../scan.ts";

test("a leading byte-order mark does not drop the first story or fence", () => {
  expect(scanSpec("\uFEFF## Story\n\n### Rule\n").map((line) => line.kind)).toEqual(["story", "prose", "rule", "prose"]);
  expect(scanSpec("\uFEFF```quint\nmodule x\n```\n").map((line) => line.kind)).toEqual(["open quint", "quint", "close", "prose"]);
});
