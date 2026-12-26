import { expect, test } from "vitest";
import { isStandardValid, type StandardSchemaLike } from "../plain-properties.ts";

const schema = (validate: (value: unknown) => unknown): StandardSchemaLike =>
  ({ "~standard": { version: 1, vendor: "test", validate } }) as StandardSchemaLike;

test("a success result carrying issues: undefined is valid", () => {
  expect(isStandardValid(schema((v) => ({ value: v, issues: undefined })), "x")).toEqual({ ok: true, value: "x" });
});

test("a result with an issues list is still invalid", () => {
  expect(isStandardValid(schema(() => ({ issues: [{ message: "bad" }] })), "x")).toEqual({ ok: false });
  expect(isStandardValid(schema((v) => ({ value: v })), "x")).toEqual({ ok: true, value: "x" });
});
