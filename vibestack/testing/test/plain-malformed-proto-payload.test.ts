import { expect, test } from "vitest";
import { generateMalformedPayloads, SeededRng } from "../plain-properties.ts";

test("the __proto__ malformed payload carries an own __proto__ key", () => {
  const payloads = generateMalformedPayloads(new SeededRng(1), { type: "x" }, 0);
  const protoPayload = payloads.find(
    (p) => p !== null && typeof p === "object" && Object.hasOwn(p, "__proto__"),
  ) as Record<string, unknown> | undefined;
  expect(protoPayload).toBeDefined();
  expect(protoPayload?.["__proto__"]).toEqual({ polluted: true });
  expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
});
