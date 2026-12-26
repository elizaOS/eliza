// spec/core/execution.md, "Story: Settle an action before publishing its callback"
import { assert, it } from "@effect/vitest"
import type { RecordedTrajectory } from "../src/runtime/trajectory-recorder.vibe"
import { rollUpTrajectoryUsage } from "../src/runtime/trajectory-usage-rollup.vibe"

it("rollUpTrajectoryUsage returns an empty rollup for null/undefined/non-iterable inputs", () => {
  for (const bad of [null, undefined, 42, {}]) {
    const rollup = rollUpTrajectoryUsage(bad as unknown as readonly RecordedTrajectory[])
    assert.strictEqual(rollup.trajectoryCount, 0)
    assert.strictEqual(rollup.totalTokens, 0)
    assert.strictEqual(rollup.costUsd, 0)
    assert.deepStrictEqual(rollup.byTrace, [])
  }
})

it("rollUpTrajectoryUsage skips null, sparse, primitive trajectory entries and non-object metrics", () => {
  const sparse = new Array(3) as unknown as RecordedTrajectory[]
  sparse[0] = null as unknown as RecordedTrajectory
  sparse[2] = {
    traceId: "trace-a",
    metrics: "invalid" as unknown as RecordedTrajectory["metrics"],
  } as RecordedTrajectory
  const valid = {
    traceId: "trace-a",
    metrics: { totalPromptTokens: 10, totalCompletionTokens: 5, totalCostUsd: 0.25 },
  } as RecordedTrajectory
  const rollup = rollUpTrajectoryUsage([...sparse, valid])
  assert.strictEqual(rollup.trajectoryCount, 1)
  assert.strictEqual(rollup.promptTokens, 10)
  assert.strictEqual(rollup.completionTokens, 5)
  assert.strictEqual(rollup.totalTokens, 15)
  assert.strictEqual(rollup.costUsd, 0.25)
  assert.strictEqual(rollup.byTrace.length, 1)
  assert.strictEqual(rollup.byTrace[0]?.traceId, "trace-a")
})

it("rollUpTrajectoryUsage handles non-string and whitespace-only traceIds without throwing in sort", () => {
  const items = [
    { traceId: 123 as unknown as string, metrics: { totalPromptTokens: 4, totalCompletionTokens: 1 } },
    { traceId: "   ", metrics: { totalPromptTokens: 6, totalCompletionTokens: 2 } },
    { traceId: " trace-b ", metrics: { totalPromptTokens: 10, totalCompletionTokens: 5 } },
    { traceId: "trace-a", metrics: { totalPromptTokens: 20, totalCompletionTokens: 10 } },
  ] as RecordedTrajectory[]
  const rollup = rollUpTrajectoryUsage(items)
  assert.strictEqual(rollup.trajectoryCount, 4)
  assert.deepStrictEqual(
    rollup.byTrace.map((b) => b.traceId),
    ["trace-a", "trace-b", ""],
  )
  const untrace = rollup.byTrace[2]!
  assert.strictEqual(untrace.trajectoryCount, 2)
  assert.strictEqual(untrace.promptTokens, 10)
  assert.strictEqual(untrace.completionTokens, 3)
})

it("rollUpTrajectoryUsage ignores prototype-inherited metric fields", () => {
  const proto = { totalPromptTokens: 9999, totalCostUsd: 500 }
  const metrics = Object.create(proto)
  metrics.totalCompletionTokens = 7
  const rollup = rollUpTrajectoryUsage([{ traceId: "t1", metrics } as RecordedTrajectory])
  assert.strictEqual(rollup.promptTokens, 0)
  assert.strictEqual(rollup.completionTokens, 7)
  assert.strictEqual(rollup.totalTokens, 7)
  assert.strictEqual(rollup.costUsd, 0)
})
