// spec/agentOrchestrator/taskLifecycle.md, "Story: Track an orchestrated coding task from creation through verified completion"
import { Effect, Exit } from "effect"
import type { Driver, Options } from "../../gen/agentOrchestrator__taskLifecycle.conformance.ts"
import type { Event, TaskLifecycle } from "../../gen/agentOrchestrator__taskLifecycle.ts"
import { OrchestratorTaskService } from "../../src/index.vibe"

let service = new OrchestratorTaskService()
const taskIds = new Map<string, string>()

function ensureTask(key: string): string {
  const existing = taskIds.get(key)
  if (existing) return existing
  const created = service.createTask({ title: `task-${key}`, goal: `goal-${key}` })
  taskIds.set(key, created.task.id)
  return created.task.id
}

function ensureCoordinatorBound(key: string, taskId: string): void {
  const doc = service.getTask(taskId)
  if (!doc || doc.task.completionCoordinatorSessionId) return
  service.attachSession(
    taskId,
    { id: `coord-${key}`, agentType: "elizaos", label: `Coord-${key}`, status: "ready", workdir: `/tmp/${key}` },
    "coordinator",
  )
}

export const driver: Driver = {
  reset() {
    service = new OrchestratorTaskService()
    taskIds.clear()
  },
  async dispatch(key: string, event: Event) {
    const id = ensureTask(key)
    const coordId = `coord-${key}`
    const contribId = `contrib-${key}`
    let exit: Exit.Exit<unknown, unknown>
    switch (event.type) {
      case "activateTask": {
        exit = await Effect.runPromiseExit(service.resumeTaskEffect(id))
        if (Exit.isSuccess(exit)) ensureCoordinatorBound(key, id)
        break
      }
      case "pauseTask": {
        exit = await Effect.runPromiseExit(service.pauseTaskEffect(id))
        break
      }
      case "archiveTask": {
        exit = await Effect.runPromiseExit(service.archiveTaskEffect(id))
        break
      }
      case "reopenTask": {
        exit = await Effect.runPromiseExit(service.reopenTaskEffect(id))
        break
      }
      case "restartTask": {
        exit = await Effect.runPromiseExit(service.restartTaskEffect(id))
        if (Exit.isSuccess(exit)) ensureCoordinatorBound(key, id)
        break
      }
      case "recordCrashRetry": {
        exit = await Effect.runPromiseExit(service.recordCrashRetryEffect(id, "crash"))
        if (Exit.isSuccess(exit)) ensureCoordinatorBound(key, id)
        break
      }
      case "reportCompletion": {
        const sessionId = event.role === "CoordinatorRole" ? coordId : contribId
        exit = await Effect.runPromiseExit(service.reportSessionCompletion(id, sessionId, "completed"))
        break
      }
      case "passValidation": {
        const doc = service.getTask(id)
        if (doc) {
          service.recordAcceptanceEvidence(id, {
            taskId: id,
            evaluatedGeneration: doc.task.lifecycle.generation,
            provedCriteria: [...doc.task.acceptanceCriteria],
            executionSucceeded: true,
          })
        }
        exit = await Effect.runPromiseExit(service.validateTaskEffect(id, { passed: true, summary: "verified" }))
        break
      }
      case "failValidation": {
        exit = await Effect.runPromiseExit(service.validateTaskEffect(id, { passed: false, summary: "failed check" }))
        break
      }
      case "humanOverrideValidation": {
        exit = await Effect.runPromiseExit(service.validateTaskEffect(id, {
          passed: event.passed,
          humanOverride: true,
          evidence: event.hasEvidence ? "operator-signoff" : "",
        }))
        break
      }
      case "blockTask":
      case "awaitUser": {
        exit = await Effect.runPromiseExit(service.transitionTask(id, event, `conformance:${event.type}`))
        break
      }
    }
    return Exit.isSuccess(exit) ? "accepted" : "refused"
  },
  observe(key: string): TaskLifecycle {
    const id = ensureTask(key)
    return service.getLifecycleState(id)!
  },
}

export const options: Options = { keys: ["t1", "t2"] }
