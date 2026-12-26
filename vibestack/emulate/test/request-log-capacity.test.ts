import { expect, test } from "vitest";
import { type ParsedRequest, RequestLog } from "../server.ts";

const request = (pathname: string): ParsedRequest => ({
  method: "GET",
  url: new URL(`http://localhost${pathname}`),
  pathname,
  namespace: "default",
  cookies: {},
  query: {},
  headers: {},
  rawBytes: Buffer.alloc(0),
  rawBody: "",
  body: undefined,
  params: {},
});

test("RequestLog falls back to the default capacity when the capacity is not finite", () => {
  const log = new RequestLog(Number.NaN);
  for (let i = 0; i < 501; i += 1) log.record(request(`/r${i}`));
  expect(log.size).toBe(500);
  expect(log.list()[0]?.path).toBe("/r1");
});

test("RequestLog keeps a finite capacity as given", () => {
  const log = new RequestLog(2);
  log.record(request("/a"));
  log.record(request("/b"));
  log.record(request("/c"));
  expect(log.list().map((entry) => entry.path)).toEqual(["/b", "/c"]);
});
