// spec/video/index.md, "Story: Transcribe a video and reuse only completed work"
import type { Driver } from "../../gen/video.conformance.ts"
import type { Event, VideoRun } from "../../gen/video.ts"
import { VideoRunSession } from "../../src/index.vibe"

const sessions = new Map<string, VideoRunSession>()

function sessionFor(key: string): VideoRunSession {
  const existing = sessions.get(key)
  if (existing !== undefined) return existing
  const created = new VideoRunSession()
  sessions.set(key, created)
  return created
}

export const driver: Driver<VideoRun> = {
  async reset() {
    for (const session of sessions.values()) {
      await session.dispose()
    }
    sessions.clear()
  },
  async dispatch(key: string, event: Event) {
    const session = sessionFor(key)
    try {
      if (event.type === "beginVideo") {
        await session.begin({
          sourceRef: event.sourceRef,
          job: event.job,
          formatName: event.formatName,
          sourceAllowed: event.sourceAllowed,
        })
        return "accepted"
      }
      if (event.type === "publishVideo") {
        await session.publish({
          sourceRef: event.sourceRef,
          job: event.job,
          formatName: event.formatName,
          artifactRef: event.artifactRef,
          verified: event.verified,
        })
        return "accepted"
      }
      if (event.type === "failVideo") {
        await session.fail()
        return "accepted"
      }
      return "refused"
    } catch {
      return "refused"
    }
  },
  async receive(key: string, raw: unknown) {
    const session = sessionFor(key)
    try {
      await session.receive(raw)
      return "accepted"
    } catch {
      return "refused"
    }
  },
  observe(key: string) {
    return sessionFor(key).state()
  },
}

export const options = { keys: ["job-a", "job-b"] }
