import { describe, expect, it } from "vitest";
import { findSecrets, redactPayload, REDACTED } from "../../redact.ts";

describe("non-string secret values", () => {
  it("redacts numeric and boolean credentials, keeps null", () => {
    expect(redactPayload({ password: 123456, apiKey: true, note: null })).toEqual({
      password: REDACTED,
      apiKey: REDACTED,
      note: null,
    });
    expect(redactPayload({ headers: { authorization: 42 } })).toEqual({
      headers: { authorization: REDACTED },
    });
  });
  it("reports them as unredacted secrets", () => {
    expect(findSecrets({ password: 123456 }).map((m) => m.path)).toEqual(["$.password"]);
    expect(findSecrets({ password: null })).toEqual([]);
  });
});
