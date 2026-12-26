import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  DEFAULT_PAIRING_PAGE_LIMIT,
  getPairingIdLabel,
  normalizePairingPageOptionsOrThrow,
  type PairingChannel,
  type PairingPageOptions,
} from "../src/types/pairing.vibe"

describe("pairing helpers guards", () => {
  it.live("ignores Object.prototype keys in getPairingIdLabel and falls back to userId", () =>
    Effect.promise(async () => {
      expect(getPairingIdLabel("telegram")).toBe("userId")
      expect(getPairingIdLabel("whatsapp")).toBe("phoneNumber")
      expect(getPairingIdLabel("googlechat")).toBe("email")
      expect(getPairingIdLabel("toString" as PairingChannel)).toBe("userId")
      expect(getPairingIdLabel("constructor" as PairingChannel)).toBe("userId")
      expect(getPairingIdLabel("valueOf" as PairingChannel)).toBe("userId")
      expect(getPairingIdLabel("__proto__" as PairingChannel)).toBe("userId")
    }),
  )

  it.live("rejects non-object options with RangeError and ignores inherited limit/offset", () =>
    Effect.promise(async () => {
      expect(normalizePairingPageOptionsOrThrow(undefined)).toEqual({
        limit: DEFAULT_PAIRING_PAGE_LIMIT,
        offset: 0,
      })
      expect(() => normalizePairingPageOptionsOrThrow(null as unknown as PairingPageOptions)).toThrow(RangeError)
      expect(() => normalizePairingPageOptionsOrThrow([] as unknown as PairingPageOptions)).toThrow(RangeError)
      expect(() => normalizePairingPageOptionsOrThrow("bad" as unknown as PairingPageOptions)).toThrow(RangeError)

      const inherited = Object.create({ limit: 7, offset: 9 }) as PairingPageOptions
      expect(normalizePairingPageOptionsOrThrow(inherited)).toEqual({
        limit: DEFAULT_PAIRING_PAGE_LIMIT,
        offset: 0,
      })
    }),
  )
})
