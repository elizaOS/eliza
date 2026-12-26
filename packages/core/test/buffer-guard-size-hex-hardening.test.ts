import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  alloc,
  byteLength,
  fromHex,
  isBuffer,
  randomBytes,
  toHex,
} from "../src/utils/buffer.vibe"

describe("utils/buffer guard, size, and 0x hex hardening", () => {
  it.live("rejects fake objects inheriting Uint8Array.prototype without typed-array storage in isBuffer", () =>
    Effect.promise(async () => {
      const fake = Object.create(Uint8Array.prototype)
      expect(isBuffer(fake)).toBe(false)
      const real = new Uint8Array([1, 2, 3])
      expect(isBuffer(real)).toBe(true)
      expect(byteLength(real)).toBe(3)
    }),
  )

  it.live("guards negative, NaN, and non-finite sizes in randomBytes and alloc without throwing RangeError", () =>
    Effect.promise(async () => {
      expect(randomBytes(-1).length).toBe(0)
      expect(randomBytes(Number.NaN).length).toBe(0)
      expect(randomBytes(Number.POSITIVE_INFINITY).length).toBe(0)
      expect(randomBytes(4).length).toBe(4)

      expect(alloc(-5).length).toBe(0)
      expect(alloc(Number.NaN).length).toBe(0)
      expect(alloc(Number.POSITIVE_INFINITY).length).toBe(0)
      expect(alloc(3).length).toBe(3)
    }),
  )

  it.live("strips leading 0x/0X prefix in fromHex so byte alignment is not shifted by the leading zero", () =>
    Effect.promise(async () => {
      expect(toHex(fromHex("0x12ab"))).toBe("12ab")
      expect(toHex(fromHex("  0Xdeadbeef  "))).toBe("deadbeef")
      expect(toHex(fromHex("12ab"))).toBe("12ab")
    }),
  )
})
