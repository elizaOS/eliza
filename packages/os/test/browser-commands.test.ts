// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { describe, expect, it } from "vitest";
import { executeCommand } from "../browser/src/commands.mjs";
import { BridgeError } from "../browser/src/protocol.mjs";

async function expectBridgeError(promise: Promise<unknown>, kind: string): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BridgeError);
  expect((caught as BridgeError).kind).toBe(kind);
}

describe('browser command policy and effect-receipt handling (spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity")', () => {
  it("blocks loading browser-internal tabs with POLICY_BLOCKED instead of UNAVAILABLE page-loading", async () => {
    const api = {
      tabs: {
        get: () => Promise.resolve({ id: 4, url: "chrome://settings", status: "loading" }),
      },
    };
    await expectBridgeError(
      executeCommand(api, { subaction: "snapshot", id: "4" }),
      "POLICY_BLOCKED",
    );
  });

  it("rejects opaque http:/https: URLs without // in list and tab control commands", async () => {
    const api = {
      tabs: {
        query: () =>
          Promise.resolve([
            { id: 1, url: "https://example.com/", title: "Valid", active: true, windowId: 1 },
            { id: 2, url: "https:opaque-not-web", title: "Opaque", active: false, windowId: 1 },
          ]),
        get: () => Promise.resolve({ id: 2, url: "https:opaque-not-web", status: "complete" }),
      },
    };
    const listed = await executeCommand(api, { subaction: "list" });
    expect(listed.tabs.map((tab) => tab.id)).toEqual(["1"]);
    await expectBridgeError(
      executeCommand(api, { subaction: "reload", id: "2" }),
      "POLICY_BLOCKED",
    );
  });

  it("classifies missing executeScript array results as BridgeError UNCERTAIN_OUTCOME instead of raw TypeError", async () => {
    const api = {
      tabs: {
        get: () => Promise.resolve({ id: 4, url: "https://example.com/form", status: "complete" }),
      },
      scripting: {
        executeScript: () => Promise.resolve(undefined),
      },
    };
    await expectBridgeError(
      executeCommand(api, {
        subaction: "click",
        id: "4",
        selector: "12345678-1234-1234-1234-1234567890ab:0:1",
      }),
      "UNCERTAIN_OUTCOME",
    );
  });

  it("classifies missing snapshot executeScript array results as BridgeError INCOMPLETE_SNAPSHOT instead of raw TypeError", async () => {
    const api = {
      tabs: {
        get: () => Promise.resolve({ id: 4, url: "https://example.com/form", status: "complete" }),
      },
      webNavigation: {
        getAllFrames: () =>
          Promise.resolve([
            { frameId: 0, documentId: "doc-1", documentLifecycle: "active", errorOccurred: false },
          ]),
      },
      scripting: {
        executeScript: () => Promise.resolve(undefined),
      },
    };
    await expectBridgeError(
      executeCommand(api, { subaction: "snapshot", id: "4" }),
      "INCOMPLETE_SNAPSHOT",
    );
  });
});
