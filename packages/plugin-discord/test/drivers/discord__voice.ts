// spec/discord/voice.md, "Story: Manage Discord voice claims, lane playback, and live transcription without leaks"
import type { Driver } from "../../gen/discord__voice.conformance.ts"
import type { Event, VoiceChannelState } from "../../gen/discord__voice.ts"
import { DiscordVoiceTargetRegistry } from "../../src/index.vibe"

let registry = new DiscordVoiceTargetRegistry()

export const driver: Driver = {
  reset() {
    registry = new DiscordVoiceTargetRegistry()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = registry.stepMachine(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<VoiceChannelState> {
    return Promise.resolve(registry.getMachineState(key))
  },
}

export const options = { keys: ["a", "b"] }
