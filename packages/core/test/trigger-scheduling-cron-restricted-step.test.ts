// spec/core/services.md, "Story: Acquire a declared service"
import { assert, it } from "@effect/vitest"
import {
  computeNextCronRunAtMs,
  parseCronExpression,
} from "../src/services/trigger-scheduling.vibe"

it("treats stepped cron day fields as restricted", () => {
  const stepped = parseCronExpression("0 0 */2 * 1")
  assert.ok(stepped)
  assert.strictEqual(stepped.dayOfMonthRestricted, true)
  assert.strictEqual(stepped.dayOfWeekRestricted, true)
  const plain = parseCronExpression("0 0 * * 1")
  assert.ok(plain)
  assert.strictEqual(plain.dayOfMonthRestricted, false)
  assert.strictEqual(
    computeNextCronRunAtMs(
      "0 0 */2 * 1",
      Date.parse("2026-01-01T00:00:00.000Z"),
      "UTC",
    ),
    Date.parse("2026-01-03T00:00:00.000Z"),
  )
})
