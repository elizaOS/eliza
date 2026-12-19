import { vi } from "vitest"

type ExposedChunk = (samples: number[]) => void

const activeSpeakerFooter = ".speaker-active-container__video-frame .video-avatar__avatar-footer span"

export function fakeZoomSpeakerPage(activeSpeakers: readonly string[], whenDone: () => void) {
  const exposed = new Map<string, ExposedChunk>()
  let poll = 0
  return {
    isClosed: () => false,
    exposeFunction: (name: string, fn: ExposedChunk): Promise<void> => {
      exposed.set(name, fn)
      return Promise.resolve()
    },
    evaluate: <T>(script: string | (() => T)): Promise<T | undefined> => {
      if (typeof script === "string") {
        if (script.includes("__elizaZoomCaptureStarted")) exposed.get("__elizaZoomAudioChunk")?.([0.25, -0.25])
        return Promise.resolve(undefined)
      }
      const speaker = activeSpeakers[poll]
      poll += 1
      if (speaker === undefined) whenDone()
      const doc = {
        querySelector: (sel: string) => (sel === activeSpeakerFooter && speaker !== undefined ? { textContent: speaker } : null),
      }
      const globals = globalThis as Record<string, unknown>
      const prev = globals.document
      globals.document = doc
      try {
        return Promise.resolve(script())
      } finally {
        if (prev === undefined) delete globals.document
        else globals.document = prev
      }
    },
  }
}

type ZoomRecordingSink = {
  pushSpeakerAudio: (key: string, samples: Float32Array) => void
  setSpeakerName: (key: string, name: string) => void
  flushSpeaker: (key: string) => void
  participantJoined: () => void
  participantLeft: () => void
}

type ZoomStartRecording = (
  page: never,
  session: { id: string; config: never; sink: ZoomRecordingSink; signal: AbortSignal; reportStatus: () => void },
) => Promise<string>

export async function recordZoomSpeakers(startRecording: ZoomStartRecording, botName: string, activeSpeakers: readonly string[]) {
  const named: Array<{ key: string; name: string }> = []
  const abortController = new AbortController()
  const page = fakeZoomSpeakerPage(activeSpeakers, () => abortController.abort())
  vi.useFakeTimers()
  try {
    const recording = startRecording(page as never, {
      id: "zoom-speaker-test",
      config: { botName } as never,
      sink: {
        pushSpeakerAudio: () => undefined,
        setSpeakerName: (key, name) => named.push({ key, name }),
        flushSpeaker: () => undefined,
        participantJoined: () => undefined,
        participantLeft: () => undefined,
      },
      signal: abortController.signal,
      reportStatus: () => undefined,
    })
    for (let step = 0; step <= activeSpeakers.length + 1 && !abortController.signal.aborted; step += 1) {
      await vi.advanceTimersByTimeAsync(2000)
    }
    const reason = await recording
    return { reason, named }
  } finally {
    vi.useRealTimers()
  }
}
