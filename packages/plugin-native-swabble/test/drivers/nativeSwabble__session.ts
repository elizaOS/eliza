// spec/nativeSwabble/session.md, "Each wake start or device switch advances the lease generation and stop clears the active lease"
import type { Driver } from "../../gen/nativeSwabble__session.conformance.ts"
import type { Event, WakeSessionState } from "../../gen/nativeSwabble__session.ts"
import { SwabbleWeb } from "../../src/index.vibe"

class StubRecognition {
  continuous = false
  interimResults = false
  lang = ""
  onresult: (() => void) | null = null
  onerror: (() => void) | null = null
  onend: (() => void) | null = null
  start(): void {}
  stop(): void {}
}

let currentPermission: "granted" | "denied" = "granted"

function installBrowserEnv(): () => void {
  const host = globalThis as unknown as Record<string, unknown>
  const prevSpeech = host.SpeechRecognition
  const prevNav = host.navigator
  host.SpeechRecognition = StubRecognition
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      permissions: {
        query: () => Promise.resolve({ state: currentPermission }),
      },
      mediaDevices: {
        getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop: () => undefined }] }),
        enumerateDevices: () => Promise.resolve([{ kind: "audioinput", deviceId: "mic-default", label: "Mic" }]),
      },
    },
  })
  return () => {
    if (prevSpeech === undefined) delete host.SpeechRecognition
    else host.SpeechRecognition = prevSpeech
    if (prevNav === undefined) delete host.navigator
    else Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav })
  }
}

let restoreEnv: (() => void) | undefined
const instances = new Map<string, SwabbleWeb>()

function forKey(key: string): SwabbleWeb {
  if (!restoreEnv) restoreEnv = installBrowserEnv()
  const existing = instances.get(key)
  if (existing) return existing
  const created = new SwabbleWeb()
  instances.set(key, created)
  return created
}

export const driver: Driver<WakeSessionState> & AsyncDisposable = {
  async reset() {
    for (const instance of instances.values()) await instance.stop()
    instances.clear()
    currentPermission = "granted"
  },
  async dispatch(key: string, event: Event) {
    const web = forKey(key)
    switch (event.type) {
      case "startWake": {
        if (web.getSessionState().phase !== "WakeIdle") return "refused"
        currentPermission = event.microphoneGranted ? "granted" : "denied"
        web.setOwnerEnabled(event.ownerEnabled)
        const res = await web.start({
          config: { triggers: ["eliza"] },
          leaseId: event.leaseId,
          deviceId: event.deviceId,
        })
        return res.started ? "accepted" : "refused"
      }
      case "pauseWake":
        return (await web.pause()) ? "accepted" : "refused"
      case "resumeWake": {
        currentPermission = event.microphoneGranted ? "granted" : "denied"
        web.setOwnerEnabled(event.ownerEnabled)
        return (await web.resume()) ? "accepted" : "refused"
      }
      case "switchDevice":
        return (await web.switchAudioDevice(event.nextDeviceId, event.nextLeaseId)) ? "accepted" : "refused"
      case "stopWake": {
        if (web.getSessionState().phase === "WakeIdle") return "refused"
        await web.stop()
        return "accepted"
      }
    }
  },
  observe(key: string): WakeSessionState {
    return forKey(key).getSessionState()
  },
  async [Symbol.asyncDispose]() {
    for (const instance of instances.values()) await instance.stop()
    instances.clear()
    restoreEnv?.()
    restoreEnv = undefined
  },
}

export const options = { keys: ["a", "b"] }
