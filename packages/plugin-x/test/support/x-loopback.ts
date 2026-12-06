// spec/x/index.md, "Story: Read recent X direct messages without replaying old messages on first connection"
import http from "node:http"
import type { AddressInfo } from "node:net"

export interface RecordedXRequest {
  readonly method: string
  readonly path: string
  readonly query: Record<string, string>
  readonly headers: Record<string, string | string[] | undefined>
  readonly body: unknown
}

export interface LoopbackXServer {
  readonly baseUrl: string
  readonly requests: RecordedXRequest[]
  setHandler(
    handler: (
      req: RecordedXRequest,
    ) => { readonly status?: number; readonly body: unknown; readonly headers?: Record<string, string> },
  ): void
  close(): Promise<void>
}

export async function startLoopbackXServer(
  initialHandler: (
    req: RecordedXRequest,
  ) => { readonly status?: number; readonly body: unknown; readonly headers?: Record<string, string> },
): Promise<LoopbackXServer> {
  let activeHandler = initialHandler
  const requests: RecordedXRequest[] = []

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8")
      const fullUrl = new URL(req.url ?? "/", "http://127.0.0.1")
      const query: Record<string, string> = {}
      fullUrl.searchParams.forEach((v, k) => {
        query[k] = v
      })
      let parsedBody: unknown = rawBody
      const ct = String(req.headers["content-type"] ?? "")
      if (rawBody.length > 0 && ct.includes("application/json")) {
        try {
          parsedBody = JSON.parse(rawBody)
        } catch {
          parsedBody = rawBody
        }
      } else if (rawBody.length > 0 && ct.includes("application/x-www-form-urlencoded")) {
        parsedBody = Object.fromEntries(new URLSearchParams(rawBody).entries())
      }
      const recorded: RecordedXRequest = {
        method: req.method ?? "GET",
        path: fullUrl.pathname,
        query,
        headers: req.headers,
        body: parsedBody,
      }
      requests.push(recorded)
      const reply = activeHandler(recorded)
      const status = reply.status ?? 200
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...(reply.headers ?? {}),
      }
      res.writeHead(status, headers)
      if (typeof reply.body === "string") {
        res.end(reply.body)
      } else if (reply.body instanceof Uint8Array) {
        res.end(Buffer.from(reply.body))
      } else {
        res.end(JSON.stringify(reply.body))
      }
    })
  })

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    setHandler(next) {
      activeHandler = next
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}
