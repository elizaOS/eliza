// spec/nativeGateway/index.md, "Story: Connect to the gateway I chose and isolate its replies"; spec/nativeGateway/index.md, "Discovery does not create a connected gateway"
import { ManagedRuntime } from "effect"
import type { Driver, Options } from "../../gen/nativeGateway.conformance.ts"
import type { Event, GatewayConnection } from "../../gen/nativeGateway.ts"
import {
  confirmGatewayHandshake,
  connectGatewayEndpoint,
  currentGatewayConnection,
  disconnectGatewayConnection,
  gatewayMachine,
  receiveGatewayEvent,
  type GatewayPlugin,
} from "../../src/index.vibe"

function makeRuntime() {
  return ManagedRuntime.make(gatewayMachine())
}

function makeFakeGatewayPort(): GatewayPlugin {
  return {
    startDiscovery: () => Promise.resolve({ gateways: [], status: "scanning" }),
    stopDiscovery: () => Promise.resolve(undefined),
    getDiscoveredGateways: () => Promise.resolve({ gateways: [], status: "idle" }),
    connect: () => Promise.resolve({ connected: true, sessionId: "session-1" }),
    disconnect: () => Promise.resolve(undefined),
    isConnected: () => Promise.resolve({ connected: false }),
    send: () => Promise.resolve({ ok: true }),
    getConnectionInfo: () => Promise.resolve({ url: null, sessionId: null, protocol: null, role: null }),
    addListener: () => Promise.resolve({ remove: () => Promise.resolve(undefined) }),
    removeAllListeners: () => Promise.resolve(undefined),
  }
}

const gateways = new Map<string, { readonly runtime: ReturnType<typeof makeRuntime>; readonly port: GatewayPlugin }>()

function gatewayOf(key: string) {
  const existing = gateways.get(key)
  if (existing !== undefined) return existing
  const created = { runtime: makeRuntime(), port: makeFakeGatewayPort() }
  gateways.set(key, created)
  return created
}

async function dispatchEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const { runtime, port } = gatewayOf(key)
  try {
    switch (event.type) {
      case "connectGateway":
        await runtime.runPromise(connectGatewayEndpoint(event.endpointId))
        return "accepted"
      case "confirmGateway":
        await runtime.runPromise(confirmGatewayHandshake(event.endpointId, event.generation, event.authenticated))
        return "accepted"
      case "disconnectGateway":
        await runtime.runPromise(disconnectGatewayConnection(port))
        return "accepted"
      default: {
        const unreachable: never = event
        return unreachable
      }
    }
  } catch {
    return "refused"
  }
}

export const driver: Driver<GatewayConnection> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const gw of gateways.values()) await gw.runtime.dispose()
    gateways.clear()
  },
  dispatch: (key, event) => dispatchEvent(key, event),
  async receive(key, raw) {
    const { runtime } = gatewayOf(key)
    try {
      await runtime.runPromise(receiveGatewayEvent(raw))
      return "accepted"
    } catch {
      return "refused"
    }
  },
  async observe(key) {
    const { runtime } = gatewayOf(key)
    return await runtime.runPromise(currentGatewayConnection())
  },
  async [Symbol.asyncDispose]() {
    for (const gw of gateways.values()) await gw.runtime.dispose()
    gateways.clear()
  },
}

export const options: Options<GatewayConnection> = { keys: ["a", "b"] }
