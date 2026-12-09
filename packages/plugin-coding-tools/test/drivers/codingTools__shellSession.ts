// spec/codingTools/shellSession.md, "Story: Gate destructive shell commands, manage background jobs, and page spilled output artifacts"
import { AgentRuntime, type IAgentRuntime } from "@elizaos/core"
import type { Driver, Options } from "../../gen/codingTools__shellSession.conformance.ts"
import type { Event, ShellSession } from "../../gen/codingTools__shellSession.ts"
import { BackgroundShellService } from "../../src/index.vibe"

let service: BackgroundShellService | undefined

function createRuntime(): IAgentRuntime {
  return new AgentRuntime({
    logLevel: "fatal",
    character: { name: "ShellSessionDriver", bio: [] },
  })
}

async function getService(): Promise<BackgroundShellService> {
  if (!service) service = await BackgroundShellService.start(createRuntime())
  return service
}

export const driver: Driver<ShellSession> = {
  async reset() {
    if (service) await service.stop()
    service = await BackgroundShellService.start(createRuntime())
  },
  async dispatch(key: string, event: Event) {
    const svc = await getService()
    const result = svc.stepShellSession(key, event)
    return result.accepted ? "accepted" : "refused"
  },
  async observe(key: string): Promise<ShellSession> {
    const svc = await getService()
    return svc.getShellSessionState(key)
  },
}

export const options: Options<ShellSession> = { keys: ["conv-a", "conv-b"] }
