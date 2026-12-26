import { describe, expect, it } from "@effect/vitest"
import {
  admitTaskChoiceResponseOrThrow,
  validateTaskChoiceWidgetOrThrow,
} from "../src/messaging/task-widgets.vibe"

function validWidget(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    taskId: "task-1",
    epoch: 0,
    contextKey: "a".repeat(64),
    callbackData: `is1:${"b".repeat(32)}`,
    expiresAt: "2027-01-01T00:00:00.000Z",
    state: "pending",
    block: {
      kind: "choice",
      id: "blk-1",
      scope: "scope-1",
      options: [{ value: "yes", label: "Yes" }],
    },
    ...overrides,
  }
}

describe("task-widgets own plain data property hardening", () => {
  it("rejects inherited prototype fields on block and option objects", () => {
    const protoOption = Object.create({ value: "yes", label: "Yes" })
    const protoBlock = Object.create({
      kind: "choice",
      id: "blk-1",
      scope: "scope-1",
      options: [protoOption],
    })
    expect(() =>
      validateTaskChoiceWidgetOrThrow(validWidget({ block: protoBlock })),
    ).toThrow("Invalid task choice widget")

    const widgetWithProtoOption = validWidget({
      block: {
        kind: "choice",
        id: "blk-1",
        scope: "scope-1",
        options: [protoOption],
      },
    })
    expect(() => validateTaskChoiceWidgetOrThrow(widgetWithProtoOption)).toThrow(
      "Invalid task choice widget",
    )
  })

  it("rejects arrays and non-plain objects masquerading as block or option", () => {
    const arrBlock = Object.assign([], {
      kind: "choice",
      id: "blk-1",
      scope: "scope-1",
      options: [{ value: "yes", label: "Yes" }],
    })
    expect(() =>
      validateTaskChoiceWidgetOrThrow(validWidget({ block: arrBlock })),
    ).toThrow("Invalid task choice widget")

    const arrOption = Object.assign([], { value: "yes", label: "Yes" })
    expect(() =>
      validateTaskChoiceWidgetOrThrow(
        validWidget({
          block: {
            kind: "choice",
            id: "blk-1",
            scope: "scope-1",
            options: [arrOption],
          },
        }),
      ),
    ).toThrow("Invalid task choice widget")

    class CustomWidget {}
    const custom = Object.assign(new CustomWidget(), validWidget())
    expect(() => validateTaskChoiceWidgetOrThrow(custom)).toThrow(
      "Invalid task choice widget",
    )
  })

  it("rejects accessor getters (TOCTOU) and symbol/non-enumerable keys on widget, block, option, and task", () => {
    const w = validWidget() as Record<string, unknown>
    let reads = 0
    Object.defineProperty(w, "taskId", {
      enumerable: true,
      get() {
        reads += 1
        return reads === 1 ? "task-1" : "evil-task"
      },
    })
    expect(() => validateTaskChoiceWidgetOrThrow(w)).toThrow(
      "Invalid task choice widget",
    )

    const wSym = validWidget() as Record<PropertyKey, unknown>
    wSym[Symbol("hidden")] = "x"
    expect(() => validateTaskChoiceWidgetOrThrow(wSym)).toThrow(
      "Invalid task choice widget",
    )

    const wNonEnum = validWidget()
    Object.defineProperty(wNonEnum, "extra", {
      enumerable: false,
      value: "sneaky",
    })
    expect(() => validateTaskChoiceWidgetOrThrow(wNonEnum)).toThrow(
      "Invalid task choice widget",
    )

    let taskReads = 0
    const getterTask = {} as { taskId: string; epoch: number }
    Object.defineProperty(getterTask, "taskId", {
      enumerable: true,
      get() {
        taskReads += 1
        return taskReads === 1 ? "task-1" : "other"
      },
    })
    Object.defineProperty(getterTask, "epoch", {
      enumerable: true,
      value: 0,
    })
    expect(() =>
      admitTaskChoiceResponseOrThrow([validWidget()], getterTask, 5),
    ).toThrow("Task choice response does not match its request")
  })

  it("preserves valid plain widgets and admission", () => {
    const w = validWidget()
    expect(() => validateTaskChoiceWidgetOrThrow(w)).not.toThrow()
    const admitted = admitTaskChoiceResponseOrThrow(
      [w],
      { taskId: "task-1", epoch: 0 },
      5,
    )
    expect(admitted.length).toBe(1)
    expect(admitted[0]?.taskId).toBe("task-1")
  })
})
