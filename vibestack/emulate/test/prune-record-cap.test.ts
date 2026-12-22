import { expect, test } from "vitest";
import { pruneRecordCap } from "../server.ts";

test("pruneRecordCap evicts every key when the cap is not a number", () => {
  const record: Record<string, unknown> = { a: 1, b: 2, c: 3 };
  pruneRecordCap(record, Number.NaN);
  expect(Object.keys(record)).toEqual([]);
});

test("pruneRecordCap keeps the newest keys under a finite cap and all under Infinity", () => {
  const finite: Record<string, unknown> = { a: 1, b: 2, c: 3 };
  pruneRecordCap(finite, 2);
  expect(Object.keys(finite)).toEqual(["b", "c"]);
  const unbounded: Record<string, unknown> = { a: 1, b: 2 };
  pruneRecordCap(unbounded, Number.POSITIVE_INFINITY);
  expect(Object.keys(unbounded)).toEqual(["a", "b"]);
});
