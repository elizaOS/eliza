// spec/video/index.md, "Story: Transcribe a video and reuse only completed work"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { IAgentRuntime, UUID } from "@elizaos/core"
import type { Driver } from "../../gen/video.conformance.ts"
import type { Event, VideoRun } from "../../gen/video.ts"
import { BinaryResolver, VideoService } from "../../src/index.vibe"

const stubRuntime = {
  agentId: "00000000-0000-0000-0000-000000000001" as UUID,
  getSetting: () => undefined,
  getService: () => null,
  getCache: () => Promise.resolve(undefined),
  setCache: () => Promise.resolve(true),
} as unknown as IAgentRuntime

const services = new Map<string, VideoService>()
let workDir: string | undefined

function getDir(): string {
  if (!workDir) workDir = mkdtempSync(join(tmpdir(), "video-conform-"))
  return workDir
}

function forKey(key: string): VideoService {
  const existing = services.get(key)
  if (existing) return existing
  const resolver = new BinaryResolver({ binariesDir: join(getDir(), `bin-${key}`) })
  const svc = new VideoService(stubRuntime, { dataDir: join(getDir(), `data-${key}`), binaries: resolver })
  services.set(key, svc)
  return svc
}

export const driver: Driver<VideoRun> & AsyncDisposable = {
  reset() {
    services.clear()
  },
  dispatch(key: string, event: Event) {
    const svc = forKey(key)
    if (event.type === "beginVideo") {
      const res = svc.beginTrackedRun(event.sourceRef, event.job, event.formatName, event.sourceAllowed)
      return res.accepted ? "accepted" : "refused"
    }
    if (event.type === "publishVideo") {
      const res = svc.publishTrackedRun(event.sourceRef, event.job, event.formatName, event.artifactRef, event.verified)
      return res.accepted ? "accepted" : "refused"
    }
    const res = svc.failTrackedRun()
    return res.accepted ? "accepted" : "refused"
  },
  observe(key: string): VideoRun {
    return forKey(key).getRunState()
  },
  [Symbol.asyncDispose]() {
    services.clear()
    if (workDir) {
      const dir = workDir
      workDir = undefined
      rmSync(dir, { recursive: true, force: true })
    }
    return Promise.resolve()
  },
}

export const options = { keys: ["a", "b"] }
