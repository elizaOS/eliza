// spec/discord/voice.md, "Story: Manage Discord voice claims, lane playback, and live transcription without leaks"
import type { Driver } from "../../gen/discord__voice.conformance.ts"
import type { Event, VoiceChannelState } from "../../gen/discord__voice.ts"
import { DiscordVoiceTargetRegistry } from "../../src/index.vibe"

let voiceTargets = new DiscordVoiceTargetRegistry()

export const driver: Driver = {
  reset() { voiceTargets = new DiscordVoiceTargetRegistry() },
  observe(key: string): VoiceChannelState { return voiceTargets.getMachineState(key) },
  dispatch(key: string, event: Event) { return voiceTargets.stepMachine(key, event).accepted ? "accepted" : "refused" },
}

export const options = { keys: ["a", "b"] }
