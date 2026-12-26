// spec/meetings/import.md, "Story: Enforce byte limits, atomic validation before media persistence, and bounded transcript windows"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { RouteInput } from "@elizaos/agent-host"
import type { AccessContext } from "@elizaos/core"

export const loopbackFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init)

export function zoomRecordingFetch(downloadUrl: string, fetched: string[]): typeof globalThis.fetch {
  return (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    fetched.push(url)
    if (url.endsWith("/participants?page_size=300")) {
      return Promise.resolve(Response.json({ participants: [] }))
    }
    if (url.endsWith("/past_meetings/123")) {
      return Promise.resolve(Response.json({ id: "123", topic: "Host Trust" }))
    }
    if (url.endsWith("/meetings/123/recordings")) {
      return Promise.resolve(Response.json({
        id: "123",
        recording_files: [
          { id: "f-vtt", file_type: "TRANSCRIPT", file_extension: "VTT", recording_type: "audio_transcript", download_url: downloadUrl },
        ],
      }))
    }
    return Promise.resolve(new Response("WEBVTT\n\n", { headers: { "content-type": "text/vtt" } }))
  }
}

export function makeRouteInput(input: {
  body?: unknown
  query?: Record<string, string>
  params?: Record<string, string>
  accessContext?: AccessContext
}): RouteInput {
  const routeInput: RouteInput & { readonly accessContext?: AccessContext } = {
    body: input.body,
    query: new Map(Object.entries(input.query ?? {})),
    parameters: new Map(Object.entries(input.params ?? {})),
    headers: new Map(),
    signal: new AbortController().signal,
    ...(input.accessContext ? { accessContext: input.accessContext } : {}),
  }
  return routeInput
}

export interface LoopbackZoomServer {
  readonly baseUrl: string
  close(): Promise<void>
}

export async function startLoopbackZoomServer(
  handler: (req: IncomingMessage, res: ServerResponse, baseUrl: string) => void,
): Promise<LoopbackZoomServer> {
  let baseUrl = ""
  const server = createServer((req, res) => handler(req, res, baseUrl))
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind loopback Zoom test server")
  }
  baseUrl = `http://127.0.0.1:${address.port}`
  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}

export function createTempStateDir(): string {
  return mkdtempSync(join(tmpdir(), "eliza-meetings-test-"))
}

export function listMediaFiles(stateDir: string): string[] {
  try {
    return readdirSync(join(stateDir, "media"))
  } catch {
    return []
  }
}

export function removeTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}
