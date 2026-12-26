// spec/nativeGateway/index.md, "Story: Connect to the gateway I chose and isolate its replies"
import { describe, expect, it } from "vitest";
import {
  descriptiveWord,
  namingWord,
  portWord,
  readGatewayConnected,
  readGatewayConnectionInfo,
  readGatewayDiscovery,
  readGatewayEndpoint,
  readGatewayEvent,
  readGatewayReply,
  seqWord,
} from "../src/gateway-words.vibe";

const endpoint = {
  stableId: "_eliza-gateway._tcp|local.|my gateway",
  name: "Local Eliza",
  host: "127.0.0.1",
  port: 3000,
  lanHost: "192.168.1.9",
  tailnetDns: "gw.tailnet.ts.net",
  gatewayPort: 3000,
  canvasPort: 18789,
  tlsEnabled: true,
  tlsFingerprintSha256: "ab12cd",
  isLocal: true,
};

describe("native gateway reply words", () => {
  it("reads every shipped reply shape through the one reader", () => {
    expect(readGatewayEndpoint(endpoint)).toEqual(endpoint);
    expect(readGatewayEndpoint({ stableId: "gw-1", name: "Local Eliza", host: "::1", port: 1, tlsEnabled: false, isLocal: true }))
      .toEqual({ stableId: "gw-1", name: "Local Eliza", host: "::1", port: 1, tlsEnabled: false, isLocal: true });
    expect(readGatewayEndpoint({ ...endpoint, port: 65535 })?.port).toBe(65535);
    for (const status of ["Discovering...", "Discovery stopped", "scanning", "ready"]) {
      expect(readGatewayDiscovery({ gateways: [endpoint], status })).toEqual({ gateways: [endpoint], status });
    }
    expect(readGatewayDiscovery({ gateways: [], status: "Discovery stopped" })).toEqual({ gateways: [], status: "Discovery stopped" });
    expect(readGatewayEvent({ event: "tick", seq: 1 })).toEqual({ event: "tick", seq: 1 });
    expect(readGatewayEvent({ event: "chat.delta", payload: { text: "hi" }, seq: 0 }))
      .toEqual({ event: "chat.delta", payload: { text: "hi" }, seq: 0 });
    expect(readGatewayEvent({ event: "tick" })).toEqual({ event: "tick" });
    expect(readGatewayConnected({ connected: true, sessionId: "9f1c2a" })).toEqual({ connected: true, sessionId: "9f1c2a" });
    expect(readGatewayConnected({ connected: false })).toEqual({ connected: false });
    expect(readGatewayConnectionInfo({ url: "wss://gw-a.local", sessionId: "9f1c2a" }))
      .toEqual({ url: "wss://gw-a.local", sessionId: "9f1c2a" });
    expect(readGatewayConnectionInfo({ url: null, sessionId: null })).toEqual({ url: null, sessionId: null });
    expect(readGatewayReply({ ok: true, payload: { echoed: "status" } })).toEqual({ ok: true, payload: { echoed: "status" } });
    expect(readGatewayReply({ ok: false, error: { code: "NOT_CONNECTED", message: "Not connected to gateway" } }))
      .toEqual({ ok: false, error: { code: "NOT_CONNECTED", message: "Not connected to gateway" } });
    expect(namingWord("gw-1")).toBe("gw-1");
    expect(descriptiveWord("Discovery stopped")).toBe("Discovery stopped");
    expect(portWord(18789)).toBe(18789);
    expect(seqWord(42)).toBe(42);
  });

  it("refuses naming words that name nothing, are padded, invisible or coerced", () => {
    for (const word of ["", " ", " gw-1", "gw-1 ", "gw\u200b-1", "gw\u202e-1", "\ufeffgw-1"]) {
      expect(namingWord(word)).toBeUndefined();
    }
    for (const word of [undefined, null, 1, true, ["gw-1"], { toString: () => "gw-1" }]) {
      expect(namingWord(word)).toBeUndefined();
      expect(descriptiveWord(word)).toBeUndefined();
      expect(portWord(word)).toBeUndefined();
      expect(seqWord(word)).toBeUndefined();
    }
    for (const word of ["", "   ", "Discovering\u200b..."]) {
      expect(descriptiveWord(word)).toBeUndefined();
    }
    for (const patch of [
      { stableId: "" }, { stableId: " gw-1" }, { name: "  " }, { host: "" }, { host: "127.0.0.1 " },
      { lanHost: "" }, { tailnetDns: " gw.ts.net" }, { tlsFingerprintSha256: "" },
      { tlsFingerprintSha256: "ab\u200b12" }, { tlsEnabled: "true" }, { isLocal: 1 },
    ]) {
      expect(readGatewayEndpoint({ ...endpoint, ...patch })).toBeUndefined();
    }
    expect(readGatewayDiscovery({ gateways: [endpoint], status: "" })).toBeUndefined();
    expect(readGatewayDiscovery({ gateways: [endpoint], status: "   " })).toBeUndefined();
    expect(readGatewayEvent({ event: "" })).toBeUndefined();
    expect(readGatewayEvent({ event: " tick" })).toBeUndefined();
    expect(readGatewayConnected({ connected: true, sessionId: "" })).toBeUndefined();
    expect(readGatewayConnected({ connected: true, sessionId: " 9f1c2a" })).toBeUndefined();
    expect(readGatewayConnected({ connected: true })).toBeUndefined();
    expect(readGatewayConnected({ connected: false, sessionId: "" })).toBeUndefined();
    expect(readGatewayConnectionInfo({ url: "", sessionId: "9f1c2a" })).toBeUndefined();
    expect(readGatewayConnectionInfo({ url: "wss://gw-a.local", sessionId: " " })).toBeUndefined();
    expect(readGatewayReply({ ok: false, error: { code: "", message: "Not connected" } })).toBeUndefined();
    expect(readGatewayReply({ ok: false, error: { code: "NOT_CONNECTED", message: "  " } })).toBeUndefined();
    expect(readGatewayReply({ ok: false, error: { code: "NOT_CONNECTED ", message: "Not connected" } })).toBeUndefined();
  });

  it("refuses ports that are not ports and sequence numbers that do not count", () => {
    for (const port of [0, -1, 65536, 3000.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(portWord(port)).toBeUndefined();
      expect(readGatewayEndpoint({ ...endpoint, port })).toBeUndefined();
    }
    for (const patch of [{ gatewayPort: 0 }, { gatewayPort: 70000 }, { canvasPort: -18789 }, { canvasPort: 1.5 }]) {
      expect(readGatewayEndpoint({ ...endpoint, ...patch })).toBeUndefined();
    }
    for (const seq of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(seqWord(seq)).toBeUndefined();
      expect(readGatewayEvent({ event: "tick", seq })).toBeUndefined();
    }
  });

  it("refuses duplicate endpoints, arrays in record clothing and flipping getters", () => {
    expect(readGatewayDiscovery({ gateways: [endpoint, { ...endpoint, name: "Other" }], status: "ready" })).toBeUndefined();
    expect(readGatewayDiscovery({ gateways: "gw-1", status: "ready" })).toBeUndefined();
    expect(readGatewayEndpoint([endpoint])).toBeUndefined();
    const arrayEvent = Object.assign([], { event: "tick", seq: 1 });
    expect(readGatewayEvent(arrayEvent)).toBeUndefined();
    let reads = 0;
    const flipping = { seq: 1 };
    Object.defineProperty(flipping, "event", {
      enumerable: true,
      get: () => (++reads === 1 ? "tick" : ""),
    });
    expect(readGatewayEvent(flipping)).toBeUndefined();
    const accessorPayload = { event: "tick" };
    Object.defineProperty(accessorPayload, "payload", { enumerable: true, get: () => ({}) });
    expect(readGatewayEvent(accessorPayload)).toBeUndefined();
    for (const value of [undefined, null, "tick", 1, true]) {
      expect(readGatewayEndpoint(value)).toBeUndefined();
      expect(readGatewayDiscovery(value)).toBeUndefined();
      expect(readGatewayEvent(value)).toBeUndefined();
      expect(readGatewayConnected(value)).toBeUndefined();
      expect(readGatewayConnectionInfo(value)).toBeUndefined();
      expect(readGatewayReply(value)).toBeUndefined();
    }
  });
});
