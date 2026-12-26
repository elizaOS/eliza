import { expect, test } from "vitest";
import { parseCookies } from "../server.ts";

test("parseCookies reads a cookie value sent in double quotes as the value it names", () => {
  expect(parseCookies('vibestack-ns="team-a"; plain=team-a; encoded="a%20b"')).toEqual({
    "vibestack-ns": "team-a",
    plain: "team-a",
    encoded: "a b",
  });
});

test("parseCookies keeps a lone quote as part of the value", () => {
  expect(parseCookies('a="; b=x"')).toEqual({ a: '"', b: 'x"' });
});
