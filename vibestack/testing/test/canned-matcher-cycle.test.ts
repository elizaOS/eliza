import { expect, test } from "vitest";
import { createCannedMatcher } from "../../emulate/fixtures.ts";

test("a cyclic canned request still matches on its text", () => {
  const matcher = createCannedMatcher<{ messages: unknown[] }, string>({
    rules: [{ textContains: "hello", respond: "matched" }],
  });
  const request: { messages: Record<string, unknown>[] } = { messages: [{ content: "hello" }] };
  request.messages[0]!.body = request;
  expect(matcher.match(request)).toBe("matched");
});
