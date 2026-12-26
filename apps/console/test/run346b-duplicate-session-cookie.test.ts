import { expect, test } from "vitest";
import { sessionCookieMatches } from "../src/dev/environment.vibe";

test("a stale duplicate session cookie does not lock out the current session", () => {
  const request = (cookie: string) => ({ headers: { cookie } }) as never;
  expect(sessionCookieMatches(request("eliza-console=stale; eliza-console=current"), "current")).toBe(true);
  expect(sessionCookieMatches(request("eliza-console=current; eliza-console=stale"), "current")).toBe(true);
  expect(sessionCookieMatches(request("eliza-console=stale"), "current")).toBe(false);
});
