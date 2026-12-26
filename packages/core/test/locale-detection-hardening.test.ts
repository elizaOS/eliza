import { describe, expect, test } from "vitest"
import {
  detectLocaleFromText,
  resolveOwnerLocale,
  type ResolveOwnerLocaleOptions,
} from "../src/runtime/locale-detection.vibe"

describe("locale-detection hardening", () => {
  test("detectLocaleFromText returns null without throwing on non-string inputs", () => {
    expect(() => detectLocaleFromText(123 as unknown as string)).not.toThrow()
    expect(detectLocaleFromText(123 as unknown as string)).toBeNull()
    expect(detectLocaleFromText({} as unknown as string)).toBeNull()
    expect(detectLocaleFromText("Hola, gracias por tu ayuda")).toBe("es")
  })

  test("resolveOwnerLocale handles nullish/malformed options and rejects control-character locale injection", () => {
    expect(() => resolveOwnerLocale(undefined as unknown as ResolveOwnerLocaleOptions)).not.toThrow()
    expect(resolveOwnerLocale(undefined as unknown as ResolveOwnerLocaleOptions)).toBe("en")
    expect(resolveOwnerLocale(null as unknown as ResolveOwnerLocaleOptions)).toBe("en")
    expect(
      resolveOwnerLocale({
        ownerLocale: 42 as unknown as string,
        defaultLocale: {} as unknown as string,
      }),
    ).toBe("en")

    // Control characters / newlines in ownerLocale or defaultLocale must be ignored (no header/prompt injection)
    expect(
      resolveOwnerLocale({
        ownerLocale: "en\r\nX-Injected: true",
        recentMessage: "Bonjour merci beaucoup",
        defaultLocale: "de\n",
      }),
    ).toBe("fr")

    expect(
      resolveOwnerLocale({
        ownerLocale: "en\u2028bad",
        defaultLocale: "es\u0000",
      }),
    ).toBe("en")

    // Valid locales still work
    expect(resolveOwnerLocale({ ownerLocale: " ja ", defaultLocale: "en" })).toBe("ja")
  })
})
