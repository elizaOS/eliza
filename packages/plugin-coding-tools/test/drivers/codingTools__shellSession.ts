// spec/codingTools/shellSession.md, "Story: Gate destructive shell commands, manage background jobs, and page spilled output artifacts"
import type { IAgentRuntime, Memory, UUID } from "@elizaos/core"
import type { Driver } from "../../gen/codingTools__shellSession.conformance.ts"
import type { BgStatus, Event, ShellSession } from "../../gen/codingTools__shellSession.ts"
import {
  BackgroundShellService,
  deleteShellOutputArtifact,
  issueDestructiveChallenge,
  persistShellOutputArtifact,
  readShellOutputArtifactPage,
  verifyAndConsumeDestructiveChallenge,
  type SpawnedBgChild,
} from "../../src/index.vibe"

interface ActiveBgHooks {
  readonly handle: string
  readonly emitStdout: (chunk: string) => void
  readonly emitExit: () => void
}

interface KeyHarness {
  readonly runtime: IAgentRuntime
  readonly bgService: BackgroundShellService
  clock: number
  challengeActive: boolean
  challengeToken: string | undefined
  challengeDigest: string
  challengeCwd: string
  challengeIssuer: string
  challengeMessage: string
  challengeExpiresAt: number
  destructiveRuns: number
  bgHandle: string | undefined
  bgHooks: ActiveBgHooks | undefined
  artifactHandle: string | undefined
  artifactActive: boolean
  artifactBytes: number
  artifactExpiresAt: number
  artifactReads: number
}

const MINUTE_MS = 60_000
const AGENT_ID = "00000000-0000-0000-0000-000000000001" as UUID
const harnesses = new Map<string, KeyHarness>()

function splitIssuer(issuer: string): { readonly roomId: string; readonly entityId: string } {
  const idx = issuer.indexOf(":")
  if (idx > 0 && idx < issuer.length - 1) {
    return { roomId: issuer.slice(0, idx), entityId: issuer.slice(idx + 1) }
  }
  return { roomId: issuer, entityId: issuer }
}

function makeMessage(issuer: string, messageId: string, text = ""): Memory {
  const { roomId, entityId } = splitIssuer(issuer)
  return {
    id: messageId,
    entityId,
    agentId: AGENT_ID,
    roomId,
    content: { text },
  }
}

function createHarness(): KeyHarness {
  const rt = {
    agentId: AGENT_ID,
    getSetting: () => undefined,
    getService: () => null,
  } as unknown as IAgentRuntime

  let pendingHooks: { emitStdout: (chunk: string) => void; emitExit: () => void } | undefined
  const bgService = new BackgroundShellService(rt, (_command, _cwd, onStdout, _onStderr, onExit): SpawnedBgChild => {
    let exited = false
    const emitExit = () => {
      if (exited) return
      exited = true
      onExit(0, null)
    }
    pendingHooks = { emitStdout: onStdout, emitExit }
    return {
      pid: 4242,
      writeStdin: () => !exited,
      kill: () => {
        exited = true
        return true
      },
      exited: () => exited,
    }
  })

  const harness: KeyHarness = {
    runtime: rt,
    bgService,
    clock: 0,
    challengeActive: false,
    challengeToken: undefined,
    challengeDigest: "",
    challengeCwd: "",
    challengeIssuer: "",
    challengeMessage: "",
    challengeExpiresAt: 0,
    destructiveRuns: 0,
    bgHandle: undefined,
    bgHooks: undefined,
    artifactHandle: undefined,
    artifactActive: false,
    artifactBytes: 0,
    artifactExpiresAt: 0,
    artifactReads: 0,
  }
  const origStart = bgService.startSession.bind(bgService)
  bgService.startSession = (args) => {
    pendingHooks = undefined
    const res = origStart(args)
    const hooks = pendingHooks as { emitStdout: (chunk: string) => void; emitExit: () => void } | undefined
    if (res.ok && hooks) {
      harness.bgHooks = { handle: res.snapshot.handle, emitStdout: hooks.emitStdout, emitExit: hooks.emitExit }
    }
    return res
  }
  return harness
}

function getOrCreate(key: string): KeyHarness {
  const existing = harnesses.get(key)
  if (existing) return existing
  const created = createHarness()
  harnesses.set(key, created)
  return created
}

async function cleanupAll(): Promise<void> {
  for (const [key, h] of harnesses) {
    if (h.artifactHandle) {
      await deleteShellOutputArtifact({ conversationId: key, handle: h.artifactHandle })
    }
    await h.bgService.stop()
  }
  harnesses.clear()
}

function bgStatusOf(h: KeyHarness, key: string): BgStatus {
  if (!h.bgHandle) return "BgNone"
  const snap = h.bgService.describe({ conversationId: key, handle: h.bgHandle })
  if (!snap.ok) return "BgNone"
  if (snap.snapshot.status === "running") return "BgRunning"
  if (snap.snapshot.status === "exited") return "BgExited"
  return "BgKilled"
}

export const driver: Driver<ShellSession> & AsyncDisposable = {
  async reset() {
    await cleanupAll()
  },
  async dispatch(key: string, event: Event) {
    const h = getOrCreate(key)
    const now = h.clock * MINUTE_MS
    if (event.type === "issueChallenge") {
      if (event.digest === "" || event.cwd === "" || event.issuer === "" || event.messageId === "") return "refused"
      const token = issueDestructiveChallenge({
        runtime: h.runtime,
        command: event.digest,
        executionDirectory: event.cwd,
        message: makeMessage(event.issuer, event.messageId),
        now,
      })
      if (!token) return "refused"
      h.challengeActive = true
      h.challengeToken = token
      h.challengeDigest = event.digest
      h.challengeCwd = event.cwd
      h.challengeIssuer = event.issuer
      h.challengeMessage = event.messageId
      h.challengeExpiresAt = h.clock + 5
      return "accepted"
    }
    if (event.type === "consumeChallenge") {
      if (!h.challengeActive || !h.challengeToken || event.digest === "" || event.cwd === "" || event.issuer === "" || event.messageId === "") {
        return "refused"
      }
      const res = verifyAndConsumeDestructiveChallenge({
        runtime: h.runtime,
        token: h.challengeToken,
        command: event.digest,
        executionDirectory: event.cwd,
        message: makeMessage(event.issuer, event.messageId, `confirm ${h.challengeToken}`),
        now,
      })
      if (!res.ok) return "refused"
      h.challengeActive = false
      h.challengeToken = undefined
      h.challengeDigest = ""
      h.challengeCwd = ""
      h.challengeIssuer = ""
      h.challengeMessage = ""
      h.challengeExpiresAt = 0
      h.destructiveRuns += 1
      return "accepted"
    }
    if (event.type === "advanceClock") {
      if (event.delta <= 0 || event.delta > 10) return "refused"
      h.clock += event.delta
      return "accepted"
    }
    if (event.type === "startBackground") {
      if (bgStatusOf(h, key) === "BgRunning") return "refused"
      const started = h.bgService.startSession({ conversationId: key, command: "echo ok", cwd: "/tmp" })
      if (!started.ok) return "refused"
      h.bgHandle = started.snapshot.handle
      return "accepted"
    }
    if (event.type === "appendBgOutput") {
      if (bgStatusOf(h, key) !== "BgRunning" || !h.bgHooks || event.bytes <= 0 || event.bytes > 1000) return "refused"
      h.bgHooks.emitStdout("a".repeat(event.bytes))
      return "accepted"
    }
    if (event.type === "pollBackground") {
      if (!h.bgHandle || bgStatusOf(h, key) === "BgNone") return "refused"
      const spec = h.bgService.getSessionSpecState(key, h.bgHandle)
      if (!spec || event.offset < spec.bgStdoutCursor || event.offset > spec.bgStdoutTotal) return "refused"
      const polled = h.bgService.poll({ conversationId: key, handle: h.bgHandle, stdoutOffset: event.offset })
      return polled.ok ? "accepted" : "refused"
    }
    if (event.type === "exitBackground") {
      if (bgStatusOf(h, key) !== "BgRunning" || !h.bgHooks) return "refused"
      h.bgHooks.emitExit()
      return "accepted"
    }
    if (event.type === "killBackground") {
      if (bgStatusOf(h, key) !== "BgRunning" || !h.bgHandle) return "refused"
      const killed = h.bgService.kill({ conversationId: key, handle: h.bgHandle })
      return killed.ok ? "accepted" : "refused"
    }
    if (event.type === "createArtifact") {
      if (event.artifactSize <= 0 || event.artifactSize > 10_000) return "refused"
      if (h.artifactHandle) {
        await deleteShellOutputArtifact({ conversationId: key, handle: h.artifactHandle })
      }
      const created = await persistShellOutputArtifact({
        conversationId: key,
        stdout: "x".repeat(event.artifactSize),
        stderr: "",
        ttlMs: 10 * MINUTE_MS,
        now,
      })
      h.artifactHandle = created.handle
      h.artifactActive = true
      h.artifactBytes = event.artifactSize
      h.artifactExpiresAt = h.clock + 10
      return "accepted"
    }
    if (!h.artifactActive || !h.artifactHandle || event.offset < 0 || event.offset > h.artifactBytes || event.limit <= 0 || event.limit > 20_000) {
      return "refused"
    }
    const page = await readShellOutputArtifactPage({
      conversationId: key,
      handle: h.artifactHandle,
      stream: "stdout",
      offset: event.offset,
      limit: event.limit,
      now,
    })
    if (!page.ok) return "refused"
    h.artifactReads += 1
    return "accepted"
  },
  observe(key: string): Promise<ShellSession> {
    const h = getOrCreate(key)
    const status = bgStatusOf(h, key)
    const spec = h.bgHandle ? h.bgService.getSessionSpecState(key, h.bgHandle) : undefined
    const activeCount = h.bgService.list(key).filter((s) => s.status === "running").length
    return Promise.resolve({
      clock: h.clock,
      challengeActive: h.challengeActive,
      challengeDigest: h.challengeDigest,
      challengeCwd: h.challengeCwd,
      challengeIssuer: h.challengeIssuer,
      challengeMessage: h.challengeMessage,
      challengeExpiresAt: h.challengeExpiresAt,
      destructiveRuns: h.destructiveRuns,
      bgStatus: status,
      bgStdoutTotal: spec?.bgStdoutTotal ?? 0,
      bgStdoutCursor: spec?.bgStdoutCursor ?? 0,
      bgActiveCount: activeCount,
      artifactActive: h.artifactActive,
      artifactBytes: h.artifactBytes,
      artifactExpiresAt: h.artifactExpiresAt,
      artifactReads: h.artifactReads,
    })
  },
  async [Symbol.asyncDispose]() {
    await cleanupAll()
  },
}

export const options = { keys: ["shell-a", "shell-b"] }
