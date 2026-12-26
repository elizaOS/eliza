import { expect, test } from "vitest";
import { FaultArmory } from "../server.ts";

test("FaultArmory drops fault headers that cannot be written to a response", () => {
  const faults = new FaultArmory();
  const armed = faults.arm({
    path: "/x",
    status: 503,
    headers: { "x-ok": "1", "x-bad": "a\r\nInjected: yes", "bad:key": "v" },
  });
  expect(armed.headers).toEqual({ "x-ok": "1" });
  expect(faults.list()[0]?.headers).toEqual({ "x-ok": "1" });
});
