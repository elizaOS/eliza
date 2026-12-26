import { expect, test } from "vitest";
import { RequestLog } from "../server.ts";

test("RequestLog list and clear trim padded method/namespace filters", () => {
  const log = new RequestLog();
  log.record({
    namespace: "ns1",
    method: "GET",
    pathname: "/x",
    query: {},
    headers: {},
    body: undefined,
  } as never);
  expect(log.list({ method: " get ", namespace: " ns1 " })).toHaveLength(1);
  log.clear(" ns1 ");
  expect(log.size).toBe(0);
});
