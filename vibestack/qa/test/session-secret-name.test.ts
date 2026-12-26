import { expect, test } from "vitest"
import { isSecretHeaderName, isSecretKeyName, redactUrl } from "../redact.ts"

test("a session identifier is named a secret, a session count is not", () => {
  for (const key of ["session", "sessionId", "session_id", "userSessionId"]) expect(isSecretKeyName(key)).toBe(true)
  for (const key of ["sessionCount", "sessionDurationMs", "sessions"]) expect(isSecretKeyName(key)).toBe(false)
  expect(isSecretHeaderName("x-session-id")).toBe(true)
  expect(isSecretHeaderName("x-session-count")).toBe(false)
  expect(redactUrl("https://example.test/home?session_id=abc123&next=/home")).toBe("https://example.test/home?session_id=[REDACTED]&next=%2Fhome")
})
