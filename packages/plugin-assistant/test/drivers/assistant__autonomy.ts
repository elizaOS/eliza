// spec/assistant/autonomy.md, "Autonomy respects enablement, global pause, interval bounds, and error ceilings"
import type { Driver } from "../../gen/assistant__autonomy.conformance.ts"
import type { AutonomyState, Event } from "../../gen/assistant__autonomy.ts"
import { AutonomyService } from "../../src/index.vibe"

const services = new Map<string, AutonomyService>()

function serviceFor(key: string): AutonomyService {
  let service = services.get(key)
  if (!service) {
    service = new AutonomyService(undefined, { autoSchedule: true })
    services.set(key, service)
  }
  return service
}

async function stopAll(): Promise<void> {
  const running = [...services.values()]
  services.clear()
  await Promise.all(running.map((service) => service.stop()))
}

export const driver: Driver<AutonomyState> & AsyncDisposable = {
  reset() {
    return stopAll()
  },
  dispatch(key: string, event: Event) {
    const service = serviceFor(key)
    let ok = false
    if (event.type === "enableAutonomy") ok = service.tryEnableAutonomy()
    else if (event.type === "disableAutonomy") ok = service.tryDisableAutonomy()
    else if (event.type === "setGlobalPause") ok = service.trySetGlobalPause(event.paused)
    else if (event.type === "setIntervalMs") ok = service.setIntervalMs(event.nextMs)
    else if (event.type === "startThink") ok = service.startThinkCycle()
    else if (event.type === "finishThinkSuccess") ok = service.finishThinkSuccess()
    else if (event.type === "finishThinkFailure") ok = service.finishThinkFailure()
    return Promise.resolve(ok ? "accepted" : "refused")
  },
  observe(key: string): Promise<AutonomyState> {
    const st = serviceFor(key).getStatus()
    return Promise.resolve({
      enabled: st.enabled,
      running: st.running,
      thinking: st.thinking,
      globalPaused: st.globalPaused,
      intervalMs: st.interval,
      consecutiveErrors: st.consecutiveErrors,
      maxErrors: st.maxErrors,
      totalCycles: st.totalCycles,
    })
  },
  [Symbol.asyncDispose]() {
    return stopAll()
  },
}

export const options = { keys: ["auto-a", "auto-b"] }
