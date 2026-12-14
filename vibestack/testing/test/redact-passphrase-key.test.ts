import { describe, expect, it } from "vitest";
import { findSecrets, isSecretKeyName, redactPayload, REDACTED } from "../../redact.ts";

describe("passphrase-class secret keys", () => {
  it("names them secret", () => {
    expect(isSecretKeyName("passphrase")).toBe(true);
    expect(isSecretKeyName("mnemonic")).toBe(true);
    expect(isSecretKeyName("seedPhrase")).toBe(true);
    expect(isSecretKeyName("username")).toBe(false);
  });
  it("redacts and reports their values", () => {
    expect(redactPayload({ passphrase: "correct horse" })).toEqual({ passphrase: REDACTED });
    expect(findSecrets({ seedPhrase: "alpha bravo" }).length).toBe(1);
  });
});
