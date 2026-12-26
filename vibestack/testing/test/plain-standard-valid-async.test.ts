import { expect, test } from "vitest";
import { isStandardValid, type StandardSchemaLike } from "../plain-properties.ts";

const schema = (validate: (value: unknown) => unknown): StandardSchemaLike =>
  ({ "~standard": { version: 1, vendor: "test", validate } }) as StandardSchemaLike;

test("an async validate result is not read as valid", () => {
  const asyncBad = schema(async () => ({ issues: [{ message: "bad" }] }));
  expect(isStandardValid(asyncBad, "bad")).toEqual({ ok: false });
});

test("a null or empty validate result is not valid, a settled value is", () => {
  expect(isStandardValid(schema(() => null), "x")).toEqual({ ok: false });
  expect(isStandardValid(schema(() => ({})), "x")).toEqual({ ok: false });
  expect(isStandardValid(schema(() => ({ issues: [{ message: "bad" }] })), "x")).toEqual({ ok: false });
  expect(isStandardValid(schema((v) => ({ value: v })), "x")).toEqual({ ok: true, value: "x" });
});
