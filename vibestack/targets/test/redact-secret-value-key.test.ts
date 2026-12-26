import { describe, expect, it } from "vitest";
import { isSecretKeyName, redactPayload } from "../../redact.ts";

describe("isSecretKeyName", () => {
  it("reads a token, key, auth, or signature value as secret", () => {
    expect(isSecretKeyName("tokenValue")).toBe(true);
    expect(isSecretKeyName("api_key_value")).toBe(true);
    expect(isSecretKeyName("authValue")).toBe(true);
    expect(isSecretKeyName("signature_value")).toBe(true);
    expect(redactPayload({ tokenValue: "abc123" })).toEqual({ tokenValue: "[REDACTED]" });
  });
  it("keeps non-secret token and key spellings", () => {
    expect(isSecretKeyName("token_count")).toBe(false);
    expect(isSecretKeyName("token_type")).toBe(false);
    expect(isSecretKeyName("primary_key")).toBe(false);
    expect(isSecretKeyName("key_id")).toBe(false);
  });
});
