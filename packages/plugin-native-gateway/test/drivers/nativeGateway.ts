// spec/nativeGateway/index.md, "Story: Connect to the gateway I chose and isolate its replies"
import type { Driver } from "../../gen/nativeGateway.conformance.ts"
import type { GatewayConnection } from "../../gen/nativeGateway.ts"
import { GatewayWeb, type GatewaySocketLike } from "../../src/index.vibe"

interface DriverSocket extends GatewaySocketLike {
  readonly endpointId: string
  readonly sentFrames: string[]
  triggerOpen(): void
  triggerMessage(data: string): void
}

function endpointUrl(endpointId: string): string {
  return endpointId === "" ? "" : `ws://${endpointId}.local:18789/`
}

function endpointFromUrl(url: string): string {
  const match = /^ws:\/\/([^.]+)\.local:18789\/$/.exec(url)
  return match ? match[1] : url
}

class ControlledSocket implements DriverSocket {
  readyState = 0
  readonly endpointId: string
  readonly sentFrames: string[] = []
  private readonly openHandlers = new Set<() => void>()
  private readonly messageHandlers = new Set<(ev: { readonly data: unknown }) => void>()
  private readonly closeHandlers = new Set<(ev: { readonly code: number; readonly reason: string }) => void>()

  constructor(endpointId: string) {
    this.endpointId = endpointId
  }

  addEventListener(type: "open", listener: () => void): void
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void
  addEventListener(type: "error", listener: () => void): void
  addEventListener(type: "close", listener: (event: { readonly code: number; readonly reason: string }) => void): void
  addEventListener(type: string, listener: (...args: never[]) => void): void {
    if (type === "open") this.openHandlers.add(listener)
    else if (type === "message") this.messageHandlers.add(listener as (ev: { readonly data: unknown }) => void)
    else if (type === "close") this.closeHandlers.add(listener as (ev: { readonly code: number; readonly reason: string }) => void)
  }

  send(data: string): void {
    this.sentFrames.push(data)
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return
    this.readyState = 3
    for (const fn of this.closeHandlers) fn({ code, reason })
  }

  triggerOpen(): void {
    this.readyState = 1
    for (const fn of this.openHandlers) fn()
  }

  triggerMessage(data: string): void {
    for (const fn of this.messageHandlers) fn({ data })
  }
}

interface Entry {
  readonly client: GatewayWeb
  readonly getSocket: () => ControlledSocket | null
  readonly clearSocket: () => void
  handshakeId: string | null
  connectPromise: Promise<unknown> | null
}

let entries = new Map<string, Entry>()

function entryFor(key: string): Entry {
  let entry = entries.get(key)
  if (!entry) {
    let activeSocket: ControlledSocket | null = null
    const client = new GatewayWeb({
      connectTimeoutMs: 60_000,
      createSocket: (url) => {
        const sock = new ControlledSocket(endpointFromUrl(url))
        activeSocket = sock
        return sock
      },
    })
    entry = {
      client,
      getSocket: () => activeSocket,
      clearSocket: () => {
        activeSocket = null
      },
      handshakeId: null,
      connectPromise: null,
    }
    entries.set(key, entry)
  }
  return entry
}

export const driver: Driver<GatewayConnection> = {
  async reset() {
    for (const entry of entries.values()) {
      await entry.client.disconnect()
      await entry.connectPromise?.catch(() => undefined)
    }
    entries = new Map()
  },
  async dispatch(key, event) {
    const entry = entryFor(key)
    const state = entry.client.getConnectionSpecState()
    switch (event.type) {
      case "connectGateway": {
        if (state.phase !== "NoGateway" || event.endpointId === "") return "refused"
        entry.clearSocket()
        entry.handshakeId = null
        const p = entry.client.connect({ url: endpointUrl(event.endpointId) })
        entry.connectPromise = p
        p.catch(() => undefined)
        const sock = entry.getSocket()
        if (!sock) return "refused"
        sock.triggerOpen()
        const rawFrame = sock.sentFrames[0]
        if (rawFrame) {
          const parsed = JSON.parse(rawFrame) as { id?: string }
          entry.handshakeId = parsed.id ?? null
        }
        return entry.client.getConnectionSpecState().phase === "GatewayHandshaking" ? "accepted" : "refused"
      }
      case "confirmGateway": {
        const sock = entry.getSocket()
        if (
          state.phase !== "GatewayHandshaking" ||
          endpointFromUrl(state.endpointId) !== event.endpointId ||
          state.connectionGeneration !== event.generation ||
          !event.authenticated ||
          !sock ||
          !entry.handshakeId
        ) {
          return "refused"
        }
        sock.triggerMessage(
          JSON.stringify({
            type: "res",
            id: entry.handshakeId,
            ok: true,
            payload: { sessionId: `sess-${event.generation}`, protocol: 3, role: "operator" },
          }),
        )
        await entry.connectPromise
        entry.connectPromise = null
        return entry.client.getConnectionSpecState().phase === "GatewayConnected" ? "accepted" : "refused"
      }
      case "disconnectGateway": {
        if (state.phase === "NoGateway") return "refused"
        await entry.client.disconnect()
        await entry.connectPromise?.catch(() => undefined)
        entry.connectPromise = null
        entry.clearSocket()
        entry.handshakeId = null
        return "accepted"
      }
    }
  },
  observe(key) {
    const s = entryFor(key).client.getConnectionSpecState()
    return {
      ...s,
      endpointId: s.endpointId === "" ? "" : endpointFromUrl(s.endpointId),
    }
  },
}
