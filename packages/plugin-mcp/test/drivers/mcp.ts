// spec/mcp/index.md, "Story: Call an explicitly enabled server with valid tool arguments"
import { once } from "node:events"
import { createServer, type Server as HttpServer } from "node:http"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { Effect, Layer } from "effect"
import type { Driver } from "../../gen/mcp.conformance.ts"
import type { Event, McpInvocation } from "../../gen/mcp.ts"
import {
  McpConnectionPolicy,
  openMcpToolInvocationSession,
  type McpToolInvocationSession,
} from "../../src/index.vibe"

interface Harness {
  readonly session: McpToolInvocationSession
  invocations: number
}

const harnesses = new Map<string, Harness>()
let httpServer: HttpServer | undefined
let endpointUrl: URL | undefined
let serverCallCount = 0

async function ensureMcpServer(): Promise<URL> {
  if (httpServer && endpointUrl) return endpointUrl
  httpServer = createServer(async (req, res) => {
    const server = new Server({ name: "conform-mcp", version: "1.0.0" }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [
        {
          name: "increment",
          description: "Increment counter with integer count >= 1",
          inputSchema: {
            type: "object",
            properties: { count: { type: "integer", minimum: 1 } },
            required: ["count"],
            additionalProperties: false,
          },
        },
      ],
    }))
    server.setRequestHandler(CallToolRequestSchema, (request) => {
      serverCallCount += 1
      const args = (request.params.arguments ?? {}) as { count?: number }
      return { content: [{ type: "text", text: `count=${String(args.count ?? 0)}` }] }
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    await server.connect(transport)
    await transport.handleRequest(req, res)
    await transport.close()
    await server.close()
  })
  httpServer.listen(0, "127.0.0.1")
  await once(httpServer, "listening")
  const addr = httpServer.address()
  if (!addr || typeof addr === "string") throw new Error("Failed to bind MCP conformance HTTP server")
  endpointUrl = new URL(`http://127.0.0.1:${addr.port}/mcp`)
  return endpointUrl
}

async function getHarness(key: string): Promise<Harness> {
  const existing = harnesses.get(key)
  if (existing) return existing
  const url = await ensureMcpServer()
  const policyLayer = Layer.succeed(McpConnectionPolicy, {
    admit: () => Effect.succeed({ kind: "http" as const, url, fetch: globalThis.fetch }),
  })
  const session = await Effect.runPromise(
    openMcpToolInvocationSession(
      { serverId: `srv-${key}`, serverEpoch: 1, transport: "HttpTransport", enabled: true },
      "increment",
    ).pipe(Effect.provide(policyLayer)),
  )
  const h: Harness = { session, invocations: 0 }
  harnesses.set(key, h)
  return h
}

export const driver: Driver<McpInvocation> & AsyncDisposable = {
  async reset() {
    for (const h of harnesses.values()) {
      await h.session.close()
    }
    harnesses.clear()
  },
  async dispatch(key: string, event: Event) {
    const h = await getHarness(key)
    if (event.type === "observeArguments") {
      const candidate = event.valid ? { count: 2 } : { count: "not-a-number" }
      return h.session.observeCandidate(candidate)
    }
    const beforeCalls = serverCallCount
    const res = await h.session.authorizeAndCall()
    if (res.outcome === "accepted") {
      if (serverCallCount !== beforeCalls + 1) {
        throw new Error(`Expected real MCP callTool to execute once, got delta ${serverCallCount - beforeCalls}`)
      }
      h.invocations += 1
      return "accepted"
    }
    return "refused"
  },
  async observe(key: string): Promise<McpInvocation> {
    const h = await getHarness(key)
    return h.session.state()
  },
  async receive(key: string, raw: unknown) {
    const h = await getHarness(key)
    return h.session.receiveRaw(raw)
  },
  async [Symbol.asyncDispose]() {
    await this.reset()
    if (httpServer) {
      const closing = httpServer
      httpServer = undefined
      endpointUrl = undefined
      await new Promise<void>((resolve) => closing.close(() => resolve()))
    }
  },
}

export const options = { keys: ["a", "b"], walks: 200 }
