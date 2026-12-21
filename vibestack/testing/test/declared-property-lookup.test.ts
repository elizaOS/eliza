import { expect, test } from "vitest";
import { Schema } from "effect";
import { contract, declared } from "../properties.ts";

test("an undeclared property name does not resolve through Object.prototype", () => {
  const c = contract({ input: Schema.Number, run: (n: number) => n });
  expect(declared(c)["constructor"]).toBeUndefined();
  expect(declared(c)["toString"]).toBeUndefined();
});
