# Discord voice and audio lanes

## Story: Manage Discord voice claims, lane playback, and live transcription without leaks

> As a Discord user, I want only one bot account to claim a voice channel at a time, audio lanes to follow deterministic priority, and leaving voice to stop playback and transcription cleanly.

### Audio lanes map deterministically to priority and ducking settings

The four lanes (`tts`, `music`, `sfx`, `ambient`) have fixed priority ordering so speech (`tts`) always outranks background audio (`music`, `ambient`) and sound effects (`sfx`).

```quint
type AudioLane = LaneTts | LaneSfx | LaneMusic | LaneAmbient

pure def audioLanePriority(lane: AudioLane): int =
  match lane {
    | LaneTts => 100
    | LaneSfx => 70
    | LaneMusic => 40
    | LaneAmbient => 10
  }

pure def audioLaneDucksLower(lane: AudioLane): bool =
  lane == LaneTts or lane == LaneSfx

pure def lawTtsOutranksBackgroundLanes(lane: AudioLane): bool =
  lane != LaneTts implies audioLanePriority(LaneTts) > audioLanePriority(lane)
```

### A voice channel has at most one owner account and leaving tears down playback and transcripts

Joining a voice channel requires the channel to be unclaimed and records the owning account. Only the owning account can start or stop playback and live transcription. Leaving the voice channel immediately clears the owner, stops active playback, and stops active transcription.

```quint
type VoiceChannelState = {
  claimed: bool,
  ownerAccount: str,
  playing: bool,
  activeLane: AudioLane,
  transcribing: bool,
  sessionsCompleted: int
}

pure val initial: VoiceChannelState = {
  claimed: false,
  ownerAccount: "",
  playing: false,
  activeLane: LaneTts,
  transcribing: false,
  sessionsCompleted: 0
}

pure val accountValues = Set("default", "alt", "")

pure def canJoinVoice(v: VoiceChannelState, account: str): bool =
  not(v.claimed) and account != ""

pure def joinVoice(v: VoiceChannelState, account: str): VoiceChannelState =
  { ...v, claimed: true, ownerAccount: account }

pure def canStartPlayback(v: VoiceChannelState, account: str, lane: AudioLane): bool =
  v.claimed and v.ownerAccount == account and (not(v.playing) or audioLanePriority(lane) >= audioLanePriority(v.activeLane))

pure def startPlayback(v: VoiceChannelState, account: str, lane: AudioLane): VoiceChannelState =
  { ...v, playing: true, activeLane: lane }

pure def canStopPlayback(v: VoiceChannelState, account: str): bool =
  v.claimed and v.ownerAccount == account and v.playing

pure def stopPlayback(v: VoiceChannelState, account: str): VoiceChannelState =
  { ...v, playing: false }

pure def canStartTranscription(v: VoiceChannelState, account: str): bool =
  v.claimed and v.ownerAccount == account and not(v.transcribing)

pure def startTranscription(v: VoiceChannelState, account: str): VoiceChannelState =
  { ...v, transcribing: true }

pure def canStopTranscription(v: VoiceChannelState, account: str): bool =
  v.claimed and v.ownerAccount == account and v.transcribing

pure def stopTranscription(v: VoiceChannelState, account: str): VoiceChannelState =
  { ...v, transcribing: false }

pure def canLeaveVoice(v: VoiceChannelState, account: str): bool =
  v.claimed and v.ownerAccount == account

pure def leaveVoice(v: VoiceChannelState, account: str): VoiceChannelState =
  {
    ...v,
    claimed: false,
    ownerAccount: "",
    playing: false,
    transcribing: false,
    sessionsCompleted: v.sessionsCompleted + 1
  }

pure def alwaysUnclaimedVoiceIsSilentAndIdle(v: VoiceChannelState): bool =
  not(v.claimed) implies (v.ownerAccount == "" and not(v.playing) and not(v.transcribing))

pure def alwaysClaimedVoiceHasOwner(v: VoiceChannelState): bool =
  v.claimed implies v.ownerAccount != ""

pure def alwaysSessionsNonNegative(v: VoiceChannelState): bool =
  v.sessionsCompleted >= 0

pure def stepClaimNeverHijacked(before: VoiceChannelState, after: VoiceChannelState): bool =
  before.claimed and after.claimed implies after.ownerAccount == before.ownerAccount

pure def sometimesCompletedVoiceSession(v: VoiceChannelState): bool =
  not(v.claimed) and v.sessionsCompleted > 0

pure val eval_witness_sometimesCompletedVoiceSession = (
  ("joinVoice", "default"),
  ("startPlayback", "default", LaneMusic),
  ("startPlayback", "default", LaneTts),
  ("startTranscription", "default"),
  ("stopPlayback", "default"),
  ("stopTranscription", "default"),
  ("leaveVoice", "default")
)
```

### Discord voice action declares its contexts, role, and inputs

`DISCORD_VOICE` exposes voice channel status, join, leave, lane playback, and live transcription controls in messaging, social, media, and connectors contexts.

```quint
import agent.* from "../kinds/agent"
import actionInput as I from "../core/actionInput"
type DiscordVoiceInput =
  | Status({ accountId: I::MaybeText })
  | Join({ guildId: str, channelId: str, accountId: I::MaybeText })
  | Leave({ guildId: str, channelId: str, accountId: I::MaybeText })
  | PlayAudio({ guildId: str, channelId: str, source: str, lane: I::MaybeText, accountId: I::MaybeText })
  | TranscribeStart({ guildId: str, channelId: str, accountId: I::MaybeText })
  | TranscribeStop({ guildId: str, channelId: str, accountId: I::MaybeText })
pure val discordVoice: Action = { name: "DISCORD_VOICE", contexts: Set(C::Messaging, C::Social, C::Media, C::Connectors), ownContexts: Set(), role: Z::Guest, via: Map(), machine: reflected, effects: [] }
```
