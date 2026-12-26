import { describe, expect, it } from "@effect/vitest"
import type { NavigateViewDetail } from "../src/events.vibe"
import { createCompletedActionNavigationState } from "../src/views/completed-action-navigation.vibe"

function withMockWindow(run: (dispatched: CustomEvent[]) => void) {
  const dispatched: CustomEvent[] = []
  const listeners = new Map<string, Set<EventListener>>()
  const fakeWindow = {
    addEventListener(type: string, fn: EventListener) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent(ev: CustomEvent) {
      dispatched.push(ev)
      return !ev.defaultPrevented
    },
  }
  const prev = (globalThis as Record<string, unknown>).window
  ;(globalThis as Record<string, unknown>).window = fakeWindow
  try {
    run(dispatched)
  } finally {
    if (prev === undefined) {
      delete (globalThis as Record<string, unknown>).window
    } else {
      ;(globalThis as Record<string, unknown>).window = prev
    }
  }
}

describe("completed-action-navigation own-data and boundary hardening", () => {
  it("fails closed on null/non-object detail or event without throwing", () => {
    withMockWindow(() => {
      const state = createCompletedActionNavigationState(() => "/home")
      expect(
        state.dispatchCompletedActionNavigation(null as unknown as NavigateViewDetail),
      ).toBe(false)
      expect(
        state.dispatchCompletedActionNavigation("bad" as unknown as NavigateViewDetail),
      ).toBe(false)
      expect(() =>
        state.markCompletedActionNavigationHandled(
          null as unknown as Event,
          { path: "/x", completedActionHandoffId: "handoff-1" } as NavigateViewDetail,
        ),
      ).not.toThrow()
      state.dispose()
    })
  })

  it("ignores prototype-inherited and getter-backed completedActionHandoffId", () => {
    let prevented = false
    const fakeEvent = {
      cancelable: true,
      preventDefault() {
        prevented = true
      },
    } as unknown as Event

    const protoDetail = Object.create({
      completedActionHandoffId: "handoff-proto",
    }) as NavigateViewDetail
    const state = createCompletedActionNavigationState(() => "/home")
    state.markCompletedActionNavigationHandled(fakeEvent, protoDetail)
    expect(prevented).toBe(false)

    let reads = 0
    const getterDetail = { path: "/x" } as unknown as NavigateViewDetail
    Object.defineProperty(getterDetail, "completedActionHandoffId", {
      enumerable: true,
      get() {
        reads += 1
        return "handoff-getter"
      },
    })
    state.markCompletedActionNavigationHandled(fakeEvent, getterDetail)
    expect(prevented).toBe(false)
    expect(reads).toBe(0)
    state.dispose()
  })

  it("freezes the returned state controller object and guards non-function readPath", () => {
    const state = createCompletedActionNavigationState(null as unknown as () => string)
    expect(Object.isFrozen(state)).toBe(true)
    const fence = state.captureCompletedActionNavigationFence()
    expect(fence()).toBe(true)
    state.dispose()
  })
})
