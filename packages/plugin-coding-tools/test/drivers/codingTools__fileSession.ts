// spec/codingTools/fileSession.md, "Story: Protect workspace files against stale edits, accidental overwrites, and secret leaks"
import { AgentRuntime, type IAgentRuntime } from "@elizaos/core"
import type { Driver, Options } from "../../gen/codingTools__fileSession.conformance.ts"
import type { Event, FileSession } from "../../gen/codingTools__fileSession.ts"
import { FileStateService } from "../../src/index.vibe"

let service: FileStateService | undefined

function createRuntime(): IAgentRuntime {
  return new AgentRuntime({
    logLevel: "fatal",
    character: { name: "FileSessionDriver", bio: [] },
  })
}

async function getService(): Promise<FileStateService> {
  if (!service) service = await FileStateService.start(createRuntime())
  return service
}

export const driver: Driver<FileSession> = {
  async reset() {
    if (service) await service.stop()
    service = await FileStateService.start(createRuntime())
  },
  async dispatch(key: string, event: Event) {
    const svc = await getService()
    const result = svc.stepFileSession(key, `/repo/${key}.txt`, event)
    return result.accepted ? "accepted" : "refused"
  },
  async observe(key: string): Promise<FileSession> {
    const svc = await getService()
    return svc.getFileSessionState(key, `/repo/${key}.txt`)
  },
}

export const options: Options<FileSession> = { keys: ["conv-a", "conv-b"] }
