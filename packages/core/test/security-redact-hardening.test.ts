import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { redactSecrets, redactSensitiveText } from "../src/security/redact.vibe"

describe("security redact PEM and secrets hardening", () => {
  it.live("strips inline key material on PEM header/footer lines instead of leaking it verbatim", () =>
    Effect.promise(async () => {
      const inlinePem =
        "-----BEGIN PRIVATE KEY-----MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBK\n"
        + "secondLineOfSecretKeyMaterial1234567890\n"
        + "KEY_BEFORE_END_MARKER-----END PRIVATE KEY-----"
      const out = redactSensitiveText(inlinePem)
      expect(out).not.toContain("MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBK")
      expect(out).not.toContain("secondLineOfSecretKeyMaterial1234567890")
      expect(out).not.toContain("KEY_BEFORE_END_MARKER")
      expect(out).toContain("-----BEGIN PRIVATE KEY-----")
      expect(out).toContain("…redacted…")
      expect(out).toContain("-----END PRIVATE KEY-----")
    }),
  )

  it.live("ignores whitespace-only secrets, array inputs, and non-string text in redactSecrets", () =>
    Effect.promise(async () => {
      const text = "hello        world secret_value_12345"
      expect(redactSecrets(text, { BLANK: "        ", REAL: "secret_value_12345" })).toBe(
        "hello        world [REDACTED:REAL]",
      )
      expect(redactSecrets(text, ["secret_value_12345"] as unknown as Record<string, string>)).toBe(text)
      expect(redactSecrets(null as unknown as string, { REAL: "secret_value_12345" })).toBe("")
    }),
  )
})
