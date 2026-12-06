// spec/video/index.md, "Story: Transcribe a video and reuse only completed work"
import type { Driver } from "../../gen/video.conformance.ts"
import type { Event, VideoRun } from "../../gen/video.ts"
import { VideoRunSession } from "../../src/index.vibe"

const videoRuns = new Map<string, VideoRunSession>()

function runOf(jobKey: string): VideoRunSession {
  const cached = videoRuns.get(jobKey)
  if (cached) return cached
  const fresh = new VideoRunSession()
  videoRuns.set(jobKey, fresh)
  return fresh
}

export const driver: Driver<VideoRun> = {
  async reset() {
    for (const run of Array.from(videoRuns.values())) await run.dispose()
    videoRuns.clear()
  },
  async dispatch(jobKey: string, event: Event) {
    const run = runOf(jobKey)
    try {
      if (event.type === "beginVideo") {
        await run.begin({ sourceRef: event.sourceRef, job: event.job, formatName: event.formatName, sourceAllowed: event.sourceAllowed })
        return "accepted"
      }
      if (event.type === "publishVideo") {
        await run.publish({ sourceRef: event.sourceRef, job: event.job, formatName: event.formatName, artifactRef: event.artifactRef, verified: event.verified })
        return "accepted"
      }
      if (event.type === "failVideo") {
        await run.fail()
        return "accepted"
      }
      return "refused"
    } catch {
      return "refused"
    }
  },
  receive(jobKey: string, raw: unknown) {
    return runOf(jobKey).receive(raw).then(() => "accepted" as const).catch(() => "refused" as const)
  },
  observe(jobKey: string) {
    return runOf(jobKey).state()
  },
}

export const options = { keys: ["job-a", "job-b"] }
