import { describe, expect, it } from "vitest";
import { isSecretKeyName, redactPayload } from "../../redact.ts";

describe("seed phrase redaction", () => {
  it("redacts a value named seed phrase or mnemonic", () => {
    expect(isSecretKeyName("seedPhrase")).toBe(true);
    expect(isSecretKeyName("mnemonic")).toBe(true);
    expect(isSecretKeyName("author")).toBe(false);
    expect(redactPayload({ seedPhrase: "alpha bravo charlie" })).toEqual({ seedPhrase: "[REDACTED]" });
  });
});
