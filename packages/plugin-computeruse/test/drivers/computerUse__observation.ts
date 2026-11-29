// spec/computerUse/observation.md, "Story: Minimize vision tokens while keeping coordinates and history strictly bounded"
import type { Driver } from "../../gen/computerUse__observation.conformance.ts"
import type { Event, ObservationWindow } from "../../gen/computerUse__observation.ts"
import { ScreenStateStore } from "../../src/scene.vibe"
import { makeTestPngBase64 } from "../support/png.ts"

interface StoreHarness {
  readonly store: ScreenStateStore
  frameIndex: number
  lastPng: string
}

const PNG_A = makeTestPngBase64(16, 16, "checker")
const PNG_B = makeTestPngBase64(16, 16, "gradient")
const PNG_C = makeTestPngBase64(20, 20, "checker")

const harnesses = new Map<string, StoreHarness>()

function forKey(key: string): StoreHarness {
  const existing = harnesses.get(key)
  if (existing) return existing
  const h: StoreHarness = {
    store: new ScreenStateStore(),
    frameIndex: 0,
    lastPng: PNG_A,
  }
  harnesses.set(key, h)
  return h
}

function nextDistinctPng(current: string, index: number): string {
  const pool = [PNG_A, PNG_B, PNG_C]
  const pick = pool[index % pool.length] ?? PNG_A
  return pick === current ? (pool[(index + 1) % pool.length] ?? PNG_B) : pick
}

export const driver: Driver = {
  reset() {
    harnesses.clear()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const h = forKey(key)
    const before = h.store.getObservationWindow()
    if (event.type === "recordChangedFrame") {
      if (event.tokensAvoided < 0) return Promise.resolve("refused")
      const pngBase64 = nextDistinctPng(h.lastPng, h.frameIndex)
      h.frameIndex += 1
      h.lastPng = pngBase64
      const width = event.tokensAvoided > 0 ? 750 : 0
      const height = event.tokensAvoided > 0 ? event.tokensAvoided : 0
      h.store.ingestCapture(
        { displayId: 0, width, height, scaleFactor: 1, pngBase64, capturedAt: 1_700_000_000_000 + h.frameIndex * 100 },
        event.attachImage,
      )
      return Promise.resolve("accepted")
    }
    if (event.type === "recordUnchangedFrame") {
      if (before.framesCaptured === 0 || event.tokensAvoided < 0) return Promise.resolve("refused")
      const width = event.tokensAvoided > 0 ? 750 : 0
      const height = event.tokensAvoided > 0 ? event.tokensAvoided : 0
      h.store.ingestCapture(
        { displayId: 0, width, height, scaleFactor: 1, pngBase64: h.lastPng, capturedAt: 1_700_000_000_000 + h.frameIndex * 100 },
        true,
      )
      return Promise.resolve("accepted")
    }
    if (event.keepEntries < 0 || event.keepEntries >= before.entries) {
      return Promise.resolve("refused")
    }
    h.store.compact(event.keepEntries)
    return Promise.resolve("accepted")
  },
  observe(key: string): Promise<ObservationWindow> {
    return Promise.resolve(forKey(key).store.getObservationWindow())
  },
}

export const options = { keys: ["a", "b"] }
