import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  getScrubMarkerPromise,
  hashScrubContent,
  isScrubDonePromise,
  type ScrubMarkerCache,
} from "../src/security/pii-scrub-markers.vibe"

function stubCache(value: unknown): ScrubMarkerCache {
  return {
    getCache: async <T,>() => value as T | undefined,
    setCache: async () => true,
    deleteCache: async () => true,
  }
}

describe("pii-scrub-markers runtime shape hardening", () => {
  it.live("rejects malformed primitive cache entries (false, 0, empty string) instead of suppressing PII scrubbing", () =>
    Effect.promise(async () => {
      for (const bad of [false, 0, "", "true", 1, [], {}, { contentHash: "abc" }]) {
        const cache = stubCache(bad)
        expect(await getScrubMarkerPromise(cache, "private content", "1")).toBeUndefined()
        expect(await isScrubDonePromise(cache, "private content", "1")).toBe(false)
      }
    }),
  )

  it.live("rejects inherited-only or throwing-getter marker objects and accepts well-formed PiiScrubDoneMarker records", () =>
    Effect.promise(async () => {
      const valid = {
        contentHash: hashScrubContent("private content"),
        rulesetVersion: "1",
        modelId: "tier0",
        completedAt: 1_700_000_000_000,
        tier0Only: true,
      }
      const inherited = Object.create(valid)
      expect(await isScrubDonePromise(stubCache(inherited), "private content", "1")).toBe(false)

      const throwing = {
        ...valid,
        get tier0Only() {
          throw new Error("boom")
        },
      }
      expect(await isScrubDonePromise(stubCache(throwing), "private content", "1")).toBe(false)

      const nonFinite = { ...valid, completedAt: Number.NaN }
      expect(await isScrubDonePromise(stubCache(nonFinite), "private content", "1")).toBe(false)

      const wrongHash = { ...valid, contentHash: hashScrubContent("other content") }
      expect(await getScrubMarkerPromise(stubCache(wrongHash), "private content", "1")).toBeUndefined()
      expect(await isScrubDonePromise(stubCache(wrongHash), "private content", "1")).toBe(false)

      const wrongVersion = { ...valid, rulesetVersion: "2" }
      expect(await getScrubMarkerPromise(stubCache(wrongVersion), "private content", "1")).toBeUndefined()
      expect(await isScrubDonePromise(stubCache(wrongVersion), "private content", "1")).toBe(false)

      expect(await isScrubDonePromise(stubCache(valid), "private content", "1")).toBe(true)
      expect(await getScrubMarkerPromise(stubCache(valid), "private content", "1")).toEqual(valid)
    }),
  )
})
