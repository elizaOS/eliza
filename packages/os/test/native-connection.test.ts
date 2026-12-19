// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { describe, expect, it } from "vitest";
import {
  NativeConnection,
  resolveStoredProfileId,
} from "../browser/src/native-connection.mjs";
import { encodeNativeMessage } from "../browser/src/native-wire.mjs";
import { BridgeError } from "../browser/src/protocol.mjs";

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

function makeConnectionHarness() {
  const alarmListeners = new Set<(alarm: { name: string }) => void>();
  const messageListeners: Array<(frame: unknown) => void> = [];
  const posted: unknown[] = [];
  const commands: unknown[] = [];
  const diagnostics: unknown[] = [];
  let disconnected = 0;

  const port = {
    postMessage: (frame: unknown) => {
      posted.push(frame);
    },
    disconnect: () => {
      disconnected++;
    },
    onMessage: {
      addListener: (fn: (frame: unknown) => void) => {
        messageListeners.push(fn);
      },
    },
    onDisconnect: {
      addListener: () => {},
    },
  };

  const browser = {
    alarms: {
      get: () => Promise.resolve({ periodInMinutes: 0.5 }),
      create: () => Promise.resolve(),
      onAlarm: {
        addListener: (fn: (alarm: { name: string }) => void) => {
          alarmListeners.add(fn);
        },
        removeListener: (fn: (alarm: { name: string }) => void) => {
          alarmListeners.delete(fn);
        },
      },
    },
    runtime: {
      connectNative: () => port,
    },
  };

  const connection = new NativeConnection({
    browser,
    nativeHost: "ai.elizaos.host",
    hello: () => Promise.resolve({ type: "hello", profileId: "prof-1" }),
    onCommand: (message: unknown) => {
      commands.push(message);
    },
    report: (error: unknown) => {
      diagnostics.push(error);
    },
    nonce: () => "nonce-1",
    setTimer: () => 1,
    clearTimer: () => {},
  });

  const emitFrame = (frame: unknown) => {
    for (const fn of messageListeners) fn(frame);
  };

  return {
    connection,
    alarmListeners,
    posted,
    commands,
    diagnostics,
    emitFrame,
    getDisconnected: () => disconnected,
  };
}

describe('native connection frame validation and lifecycle guards (spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity")', () => {
  it("registers no blank or non-string stored profile id as the profile identity", () => {
    const generate = () => "generated-uuid";
    expect(resolveStoredProfileId("prof-1", generate)).toBe("prof-1");
    expect(resolveStoredProfileId(" prof-1 ", generate)).toBe("prof-1");
    expect(resolveStoredProfileId("", generate)).toBe("generated-uuid");
    expect(resolveStoredProfileId("   ", generate)).toBe("generated-uuid");
    expect(resolveStoredProfileId(42, generate)).toBe("generated-uuid");
    expect(resolveStoredProfileId(undefined, generate)).toBe("generated-uuid");
    expect(resolveStoredProfileId(null, generate)).toBe("generated-uuid");
  });

  it("closes the transport with INVALID_REQUEST on falsy or non-object native frames instead of silently ignoring them", async () => {
    const harness = makeConnectionHarness();
    await harness.connection.connect();
    harness.emitFrame({
      type: "hello-ack",
      nonce: "nonce-1",
      profileId: "prof-1",
    });
    expect(harness.connection.current?.ready).toBe(true);

    harness.emitFrame(null);
    await flushMicrotasks();
    expect(harness.connection.current).toBeNull();
    expect(harness.getDisconnected()).toBe(1);
    expect(harness.diagnostics.at(-1)).toBeInstanceOf(BridgeError);
    expect((harness.diagnostics.at(-1) as BridgeError).kind).toBe("INVALID_REQUEST");
  });

  it("rejects array or primitive frames instead of forwarding them to onCommand", async () => {
    const harness = makeConnectionHarness();
    await harness.connection.connect();
    harness.emitFrame({
      type: "hello-ack",
      nonce: "nonce-1",
      profileId: "prof-1",
    });

    harness.emitFrame([1, 2, 3]);
    await flushMicrotasks();
    expect(harness.commands).toEqual([]);
    expect(harness.connection.current).toBeNull();
    expect(harness.diagnostics.at(-1)).toBeInstanceOf(BridgeError);
    expect((harness.diagnostics.at(-1) as BridgeError).kind).toBe("INVALID_REQUEST");
  });

  it("deduplicates alarm listeners across repeated start() calls and removes the listener on stop()", async () => {
    const harness = makeConnectionHarness();
    await harness.connection.start();
    await harness.connection.start();
    expect(harness.alarmListeners.size).toBe(1);

    harness.connection.stop();
    expect(harness.alarmListeners.size).toBe(0);
    expect(harness.connection.current).toBeNull();
  });

  it("reassembles multi-chunk native messages produced by encodeNativeMessage without closing the transport", async () => {
    const harness = makeConnectionHarness();
    await harness.connection.connect();
    harness.emitFrame({
      type: "hello-ack",
      nonce: "nonce-1",
      profileId: "prof-1",
    });

    const largeCommand = {
      type: "command",
      id: "cmd-chunked-1",
      command: {
        subaction: "fill",
        id: "1",
        selector: "#body",
        text: "a".repeat(50 * 1024),
      },
    };
    const frames = encodeNativeMessage(largeCommand);
    expect(frames.length).toBeGreaterThan(1);

    for (const frame of frames) harness.emitFrame(frame);
    await flushMicrotasks();

    expect(harness.getDisconnected()).toBe(0);
    expect(harness.connection.current?.ready).toBe(true);
    expect(harness.diagnostics).toEqual([]);
    expect(harness.commands).toEqual([largeCommand]);
  });

  it("rejects a completed chunk transfer whose decoded JSON is null", async () => {
    const harness = makeConnectionHarness();
    await harness.connection.connect();
    harness.emitFrame({
      type: "hello-ack",
      nonce: "nonce-1",
      profileId: "prof-1",
    });

    harness.emitFrame({
      type: "chunk",
      id: "null-transfer",
      index: 0,
      count: 1,
      data: btoa("null"),
    });
    await flushMicrotasks();

    expect(harness.commands).toEqual([]);
    expect(harness.connection.current).toBeNull();
    expect(harness.getDisconnected()).toBe(1);
    expect(harness.diagnostics.at(-1)).toBeInstanceOf(BridgeError);
    expect((harness.diagnostics.at(-1) as BridgeError).kind).toBe("INVALID_REQUEST");
  });
});
