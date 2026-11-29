// spec/nativeTalkmode/audioPolicy.md, "Output mute and volume zero change audibility without stopping capture or active TTS progress"
import type { Driver } from "../../gen/nativeTalkmode__audioPolicy.conformance.ts"
import type { Event, TalkAudioPolicyState } from "../../gen/nativeTalkmode__audioPolicy.ts"
import { TalkModeWeb } from "../../src/index.vibe"

class DriverSpeechRecognition {
  continuous = false
  interimResults = false
  lang = ""
  onresult: (() => void) | null = null
  onerror: (() => void) | null = null
  onend: (() => void) | null = null
  start(): void {}
  stop(): void {}
}

class DriverUtterance {
  text: string
  lang = "en-US"
  rate = 1
  volume = 1
  onstart: (() => void) | null = null
  onend: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(text: string) {
    this.text = text
  }
}

function installBrowserSpeech(): () => void {
  const host = globalThis as unknown as Record<string, unknown>
  const prevRec = host.SpeechRecognition
  const prevUtt = host.SpeechSynthesisUtterance
  const prevSynth = host.speechSynthesis
  host.SpeechRecognition = DriverSpeechRecognition
  host.SpeechSynthesisUtterance = DriverUtterance
  host.speechSynthesis = {
    speaking: false,
    speak(utterance: DriverUtterance) {
      utterance.onstart?.()
    },
    cancel() {},
  }
  return () => {
    if (prevRec === undefined) delete host.SpeechRecognition
    else host.SpeechRecognition = prevRec
    if (prevUtt === undefined) delete host.SpeechSynthesisUtterance
    else host.SpeechSynthesisUtterance = prevUtt
    if (prevSynth === undefined) delete host.speechSynthesis
    else host.speechSynthesis = prevSynth
  }
}

let restoreEnv: (() => void) | undefined
const instances = new Map<string, TalkModeWeb>()

function forKey(key: string): TalkModeWeb {
  if (!restoreEnv) restoreEnv = installBrowserSpeech()
  const existing = instances.get(key)
  if (existing) return existing
  const created = new TalkModeWeb()
  instances.set(key, created)
  return created
}

export const driver: Driver<TalkAudioPolicyState> & AsyncDisposable = {
  async reset() {
    for (const instance of instances.values()) await instance.stop()
    instances.clear()
  },
  async dispatch(key: string, event: Event) {
    const web = forKey(key)
    switch (event.type) {
      case "startCapture": {
        const res = await web.start()
        return res.started ? "accepted" : "refused"
      }
      case "stopCapture":
        return (await web.stopCapture()) ? "accepted" : "refused"
      case "startTts": {
        const before = web.getPolicySpecState().ttsUtteranceId
        if (event.utteranceId === "" || before === event.utteranceId) {
          const refused = await web.speak({ text: "x", utteranceId: event.utteranceId })
          return refused.completed ? "accepted" : "refused"
        }
        void web.speak({ text: "hello", utteranceId: event.utteranceId })
        await Promise.resolve()
        return web.getPolicySpecState().ttsUtteranceId === event.utteranceId ? "accepted" : "refused"
      }
      case "finishTts":
        return (await web.finishUtterance(event.utteranceId)) ? "accepted" : "refused"
      case "setOutputMute":
        return (await web.setOutputMuted(event.muted)) ? "accepted" : "refused"
      case "setOutputVolume":
        return (await web.setOutputVolumePct(event.volumePct)) ? "accepted" : "refused"
    }
  },
  observe(key: string): TalkAudioPolicyState {
    return forKey(key).getPolicySpecState()
  },
  async [Symbol.asyncDispose]() {
    for (const instance of instances.values()) await instance.stop()
    instances.clear()
    restoreEnv?.()
    restoreEnv = undefined
  },
}

export const options = { keys: ["a", "b"] }
