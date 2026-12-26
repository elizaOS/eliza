// spec/core/execution.md, "Story: Settle an action before publishing its callback"
import { assert, it } from "@effect/vitest"
import {
  appendContextEvent,
  createContextObject,
  type ContextEvent,
  type ContextObject,
} from "../src/runtime/context-object.vibe"

const EVENT_1: ContextEvent = {
  id: "evt-1",
  type: "instruction",
  content: "hello",
}

const EVENT_2: ContextEvent = {
  id: "evt-2",
  type: "instruction",
  content: "world",
}

it("createContextObject freezes its events array and isolates caller array mutations", () => {
  const inputEvents: ContextEvent[] = [EVENT_1]
  const ctx = createContextObject({ id: "ctx-1", events: inputEvents })
  assert.strictEqual(Object.isFrozen(ctx.events), true)
  inputEvents.push(EVENT_2)
  assert.strictEqual(ctx.events.length, 1)
  assert.throws(() => {
    ;(ctx.events as ContextEvent[]).push(EVENT_2)
  }, TypeError)
})

it("createContextObject skips sparse holes and non-object entries in events and handles non-array events safely", () => {
  const sparse = new Array(3) as ContextEvent[]
  sparse[1] = EVENT_1
  sparse[2] = null as unknown as ContextEvent
  const ctx = createContextObject({ id: "ctx-sparse", events: sparse })
  assert.deepStrictEqual(ctx.events, [EVENT_1])

  const ctxNull = createContextObject({
    id: "ctx-null",
    events: null as unknown as readonly ContextEvent[],
  })
  assert.deepStrictEqual(ctxNull.events, [])
  assert.strictEqual(Object.isFrozen(ctxNull.events), true)
})

it("appendContextEvent returns a frozen events array and ignores null/non-object events without throwing", () => {
  const ctx = createContextObject({ id: "ctx-2", events: [EVENT_1] })
  const next = appendContextEvent(ctx, EVENT_2)
  assert.strictEqual(Object.isFrozen(next.events), true)
  assert.deepStrictEqual(next.events, [EVENT_1, EVENT_2])
  assert.throws(() => {
    ;(next.events as ContextEvent[]).push(EVENT_1)
  }, TypeError)

  const unchanged = appendContextEvent(ctx, null as unknown as ContextEvent)
  assert.deepStrictEqual(unchanged.events, [EVENT_1])
  assert.strictEqual(Object.isFrozen(unchanged.events), true)

  const fromMalformedCtx = appendContextEvent(null as unknown as ContextObject, EVENT_1)
  assert.deepStrictEqual(fromMalformedCtx.events, [EVENT_1])
  assert.strictEqual(Object.isFrozen(fromMalformedCtx.events), true)
})
