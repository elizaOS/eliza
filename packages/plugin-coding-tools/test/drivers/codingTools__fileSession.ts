// spec/codingTools/fileSession.md, "Story: Protect workspace files against stale edits, accidental overwrites, and secret leaks"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import * as path from "node:path"
import type { IAgentRuntime, Memory, UUID } from "@elizaos/core"
import type { Driver } from "../../gen/codingTools__fileSession.conformance.ts"
import type { Event, FileSession } from "../../gen/codingTools__fileSession.ts"
import {
  FILE_STATE_SERVICE,
  FileStateService,
  SANDBOX_SERVICE,
  SESSION_CWD_SERVICE,
  SandboxService,
  SessionCwdService,
  editFileHandler,
  fileRevision,
  readFileHandler,
  resolveFileReadReference,
  writeFileHandler,
} from "../../src/index.vibe"

interface KeyHarness {
  readonly filePath: string
  onceTag: string
  twiceTag: string
  tagCounter: number
  currentRev: number
  lastRefToken: string | undefined
  readonly revToInt: Map<string, number>
  readonly intToRev: Map<number, string>
}

const SECRET_SNIPPET = "AKIAIOSFODNN7EXAMPLE"
const AGENT_ID = "00000000-0000-0000-0000-000000000001" as UUID

let workspaceDir: string | undefined
let sandboxService: SandboxService | undefined
let fileStateService: FileStateService | undefined
let sessionCwdService: SessionCwdService | undefined
let runtime: IAgentRuntime | undefined
const harnesses = new Map<string, KeyHarness>()

async function statFile(filePath: string) {
  try {
    const info = await fs.stat(filePath)
    return { exists: true, isFile: info.isFile(), isDirectory: info.isDirectory(), ino: info.ino, size: info.size, mtimeMs: info.mtimeMs }
  } catch {
    return { exists: false, isFile: false, isDirectory: false, ino: 0, size: 0, mtimeMs: 0 }
  }
}

function makeMessage(key: string): Memory {
  return {
    id: `00000000-0000-0000-0000-0000000000${key === "file-a" ? "11" : "12"}`,
    entityId: AGENT_ID,
    agentId: AGENT_ID,
    roomId: key,
    content: { text: "" },
  }
}

function makeCleanBody(tagCounter: number): { readonly onceTag: string; readonly twiceTag: string; readonly body: string } {
  const onceTag = `ONCE_${tagCounter}`
  const twiceTag = `TWICE_${tagCounter}`
  const pad = "p".repeat(tagCounter * 12)
  return { onceTag, twiceTag, body: `${onceTag}\n${twiceTag}\n${twiceTag}\n${pad}\n` }
}

async function ensureEnvironment(): Promise<void> {
  if (workspaceDir && sandboxService && fileStateService && sessionCwdService && runtime) return
  const rawDir = await fs.mkdtemp(path.join(tmpdir(), "eliza-filesession-driver-"))
  workspaceDir = await fs.realpath(rawDir)
  const services = new Map<string, unknown>()
  const rt = {
    agentId: AGENT_ID,
    getSetting: (k: string) => (k === "CODING_TOOLS_WORKSPACE_ROOTS" ? workspaceDir : undefined),
    getService: (k: string) => services.get(k) ?? null,
  } as unknown as IAgentRuntime
  sandboxService = await SandboxService.start(rt)
  fileStateService = await FileStateService.start(rt)
  sessionCwdService = await SessionCwdService.start(rt)
  services.set(SANDBOX_SERVICE, sandboxService)
  services.set(FILE_STATE_SERVICE, fileStateService)
  services.set(SESSION_CWD_SERVICE, sessionCwdService)
  runtime = rt
}

async function ensureKey(key: string): Promise<KeyHarness> {
  await ensureEnvironment()
  const existing = harnesses.get(key)
  if (existing) return existing
  const filePath = path.join(workspaceDir!, `${key}.txt`)
  const initialBody = makeCleanBody(1)
  await fs.writeFile(filePath, initialBody.body, "utf8")
  const st = await statFile(filePath)
  const rev = fileRevision(st)
  const harness: KeyHarness = {
    filePath,
    onceTag: initialBody.onceTag,
    twiceTag: initialBody.twiceTag,
    tagCounter: 1,
    currentRev: 1,
    lastRefToken: undefined,
    revToInt: new Map([[rev, 1]]),
    intToRev: new Map([[1, rev]]),
  }
  harnesses.set(key, harness)
  return harness
}

async function recordDiskRevision(h: KeyHarness): Promise<void> {
  const st = await statFile(h.filePath)
  if (!st.exists) return
  const rev = fileRevision(st)
  h.currentRev += 1
  h.revToInt.set(rev, h.currentRev)
  h.intToRev.set(h.currentRev, rev)
}

async function cleanupWorkspace(): Promise<void> {
  if (sandboxService) await sandboxService.stop()
  if (fileStateService) await fileStateService.stop()
  if (sessionCwdService) await sessionCwdService.stop()
  if (workspaceDir) await fs.rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined)
  workspaceDir = undefined
  sandboxService = undefined
  fileStateService = undefined
  sessionCwdService = undefined
  runtime = undefined
  harnesses.clear()
}

export const driver: Driver<FileSession> & AsyncDisposable = {
  async reset() {
    await cleanupWorkspace()
    await ensureEnvironment()
  },
  async dispatch(key: string, event: Event) {
    const h = await ensureKey(key)
    const msg = makeMessage(key)
    const rt = runtime!
    if (event.type === "readFile") {
      const res = await readFileHandler(rt, msg, undefined, { parameters: { file_path: h.filePath } })
      if (!res.success) return "refused"
      const ref = (res.data as { reference?: unknown } | undefined)?.reference
      if (typeof ref === "string") h.lastRefToken = ref
      return "accepted"
    }
    if (event.type === "continueRead") {
      const expectedRev = h.intToRev.get(event.expectedRev) ?? "unknown-rev"
      const token = h.lastRefToken ?? `file:${"0".repeat(64)}`
      const res = await readFileHandler(rt, msg, undefined, { parameters: { reference: token, expectedRevision: expectedRev } })
      return res.success ? "accepted" : "refused"
    }
    if (event.type === "editFile") {
      const oldString = event.matchCount <= 0 ? "MISSING_TOKEN" : event.matchCount === 1 ? h.onceTag : h.twiceTag
      const nextId = h.tagCounter + 1
      const cleanReplacement = event.matchCount === 1 ? `ONCE_${nextId}${"x".repeat(nextId)}` : `TWICE_${nextId}${"x".repeat(nextId)}`
      const newString = event.hasSecret ? `${cleanReplacement} ${SECRET_SNIPPET}` : cleanReplacement
      const res = await editFileHandler(rt, msg, undefined, {
        parameters: { file_path: h.filePath, old_string: oldString, new_string: newString, replace_all: event.replaceAll },
      })
      if (!res.success) return "refused"
      h.tagCounter = nextId
      if (event.matchCount === 1) h.onceTag = cleanReplacement
      else h.twiceTag = cleanReplacement
      h.lastRefToken = undefined
      await recordDiskRevision(h)
      return "accepted"
    }
    if (event.type === "writeExistingFile" || event.type === "createNewFile") {
      const st = await statFile(h.filePath)
      const expectExisting = event.type === "writeExistingFile"
      if (st.exists !== expectExisting) return "refused"
      const nextId = h.tagCounter + 1
      const nextBody = makeCleanBody(nextId)
      const content = event.hasSecret ? `${nextBody.body}${SECRET_SNIPPET}\n` : nextBody.body
      const overwrite = event.type === "writeExistingFile" ? event.overwrite : false
      const res = await writeFileHandler(rt, msg, undefined, {
        parameters: { file_path: h.filePath, content, overwrite },
      })
      if (!res.success) return "refused"
      h.tagCounter = nextId
      h.onceTag = nextBody.onceTag
      h.twiceTag = nextBody.twiceTag
      h.lastRefToken = undefined
      await recordDiskRevision(h)
      return "accepted"
    }
    if (event.type === "externalModify") {
      const st = await statFile(h.filePath)
      if (!st.exists) return "refused"
      h.tagCounter += 1
      const nextBody = makeCleanBody(h.tagCounter)
      await fs.writeFile(h.filePath, nextBody.body, "utf8")
      const nextSec = Math.floor(st.mtimeMs / 1000) + h.tagCounter + 1
      await fs.utimes(h.filePath, nextSec, nextSec)
      h.onceTag = nextBody.onceTag
      h.twiceTag = nextBody.twiceTag
      await recordDiskRevision(h)
      return "accepted"
    }
    const st = await statFile(h.filePath)
    if (!st.exists) return "refused"
    await fs.unlink(h.filePath)
    return "accepted"
  },
  async observe(key: string): Promise<FileSession> {
    const h = await ensureKey(key)
    const st = await statFile(h.filePath)
    const meta = fileStateService!.get(key, h.filePath)
    const session = fileStateService!.getSessionState(key, h.filePath)
    const resolvedRef = st.exists && h.lastRefToken ? resolveFileReadReference({ conversationId: key, token: h.lastRefToken }) : undefined
    const currentRev = st.exists ? (h.revToInt.get(fileRevision(st)) ?? h.currentRev) : h.currentRev
    const lastReadRev = meta ? (h.revToInt.get(meta.revision) ?? 0) : 0
    const refRev = resolvedRef ? (h.revToInt.get(resolvedRef.revision) ?? 0) : 0
    return {
      currentRev,
      lastReadRev,
      hasRead: meta !== undefined,
      fileExists: st.exists,
      refBound: resolvedRef !== undefined,
      refRev,
      editsApplied: session?.editsApplied ?? 0,
      writesApplied: session?.writesApplied ?? 0,
    }
  },
  async [Symbol.asyncDispose]() {
    await cleanupWorkspace()
  },
}

export const options = { keys: ["file-a", "file-b"] }
