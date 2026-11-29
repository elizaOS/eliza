// spec/meetings/index.md, "Story: Join a meeting as a disclosed transcription guest"
import type { Driver, Options } from "../../gen/meetings.conformance.ts"
import type { MeetingCapture, MeetingProvider } from "../../gen/meetings.ts"
import {
  MeetingService,
  MeetingTranscriptWriter,
  type MeetingPlatform,
  type MeetingPlatformAdapter,
} from "@elizaos/plugin-meetings"

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

interface KeyHarness {
  readonly service: MeetingService
  sessionKey: string | null
  admissionGate: Deferred<boolean> | null
  disclosureGate: Deferred<boolean> | null
  admissionReady: Deferred<void> | null
  disclosureReady: Deferred<void> | null
  joinPromise: Promise<unknown> | null
}

const PROVIDER_URL: Readonly<Record<MeetingProvider, { readonly platform: MeetingPlatform; readonly url: string }>> = {
  GoogleMeet: { platform: "google_meet", url: "https://meet.google.com/abc-defg-hij" },
  MicrosoftTeams: { platform: "teams", url: "https://teams.microsoft.com/l/meetup-join/conf-run-1" },
  ZoomMeeting: { platform: "zoom", url: "https://zoom.us/j/1234567890" },
}

const INITIAL_CAPTURE: MeetingCapture = {
  capturePhase: "NoMeeting",
  provider: "GoogleMeet",
  sessionKey: "",
  disclosed: false,
  transcript: [],
  nextSeq: 1,
}

const harnesses = new Map<string, KeyHarness>()

function harnessOf(key: string): KeyHarness {
  const existing = harnesses.get(key)
  if (existing !== undefined) return existing
  const holder: { ref: KeyHarness | null } = { ref: null }
  const makeAdapter = (platform: MeetingPlatform): MeetingPlatformAdapter => ({
    platform,
    join: (args) =>
      Promise.resolve({
        nativeMeetingId: args.nativeMeetingId,
        waitForAdmission: () => {
          const h = holder.ref!
          const gate = createDeferred<boolean>()
          h.admissionGate = gate
          h.admissionReady?.resolve()
          return gate.promise
        },
        announceDisclosure: () => {
          const h = holder.ref!
          const gate = createDeferred<boolean>()
          h.disclosureGate = gate
          h.disclosureReady?.resolve()
          return gate.promise
        },
        leave: () => Promise.resolve(),
      }),
  })
  const service = new MeetingService(undefined, {
    writer: new MeetingTranscriptWriter(":memory:"),
    adapters: new Map<MeetingPlatform, MeetingPlatformAdapter>([
      ["google_meet", makeAdapter("google_meet")],
      ["teams", makeAdapter("teams")],
      ["zoom", makeAdapter("zoom")],
    ]),
  })
  const created: KeyHarness = {
    service,
    sessionKey: null,
    admissionGate: null,
    disclosureGate: null,
    admissionReady: null,
    disclosureReady: null,
    joinPromise: null,
  }
  holder.ref = created
  harnesses.set(key, created)
  return created
}

export const driver: Driver<MeetingCapture> = {
  async reset() {
    for (const h of harnesses.values()) {
      h.admissionGate?.resolve(false)
      h.disclosureGate?.resolve(false)
      if (h.joinPromise) await h.joinPromise.catch(() => undefined)
      await h.service.stop()
    }
    harnesses.clear()
  },
  async dispatch(key, event) {
    const h = harnessOf(key)
    switch (event.type) {
      case "requestJoin": {
        if (h.sessionKey !== null || event.sessionKey === "") return "refused"
        const target = PROVIDER_URL[event.provider]
        h.sessionKey = event.sessionKey
        h.admissionReady = createDeferred<void>()
        h.disclosureReady = createDeferred<void>()
        h.joinPromise = h.service.requestJoin({
          sessionId: event.sessionKey,
          platform: target.platform,
          meetingUrl: target.url,
          ownerId: key,
        })
        await h.admissionReady.promise
        return "accepted"
      }
      case "observeJoin": {
        if (h.sessionKey !== event.sessionKey || h.admissionGate === null) return "refused"
        const gate = h.admissionGate
        h.admissionGate = null
        gate.resolve(event.accepted)
        if (event.accepted) {
          await h.disclosureReady!.promise
        } else {
          await h.joinPromise
        }
        return "accepted"
      }
      case "observeDisclosure": {
        if (h.sessionKey !== event.sessionKey || h.disclosureGate === null) return "refused"
        const gate = h.disclosureGate
        h.disclosureGate = null
        gate.resolve(event.disclosed)
        await h.joinPromise
        return "accepted"
      }
      case "appendSegment": {
        if (h.sessionKey !== event.sessionKey) return "refused"
        return h.service.appendLiveSegment(event.sessionKey, event.segment) ? "accepted" : "refused"
      }
      case "stopCapture": {
        if (h.sessionKey !== event.sessionKey) return "refused"
        const stopping = await h.service.beginLeaveMeeting(event.sessionKey)
        return stopping !== null ? "accepted" : "refused"
      }
      case "finishTranscript": {
        if (h.sessionKey !== event.sessionKey) return "refused"
        const settled = h.service.finishLeaveMeeting(event.sessionKey, "owner_left", event.saved)
        return settled !== null ? "accepted" : "refused"
      }
      default: {
        const unreachable: never = event
        return unreachable
      }
    }
  },
  observe(key): MeetingCapture {
    const h = harnessOf(key)
    if (h.sessionKey === null) return INITIAL_CAPTURE
    return h.service.getSessionCaptureState(h.sessionKey) ?? INITIAL_CAPTURE
  },
}

export const options: Options<MeetingCapture> = { keys: ["owner-1", "owner-2"] }
