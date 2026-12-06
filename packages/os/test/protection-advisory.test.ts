// spec/os/browser/protection.md, "A page shows look-alike advice always, unscanned advice only as the build chose, and a mark only for the same finding and a bound owner"
import { describe, expect, it } from "vitest";
import { createProtectionAdvisory } from "../browser/protection/advisory.mjs";

type MessageListener = (
  message: unknown,
  sender: unknown,
  respond: (reply: unknown) => void,
) => unknown;

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 16; i++) await Promise.resolve();
}

function makeAdvisoryHarness(options: {
  tabs?: Array<{ id: number; url: string }>;
  onExecuteScript?: (call: {
    target: { tabId: number; documentIds: string[] };
    args: [unknown];
  }) => Promise<unknown>;
} = {}) {
  const tabs = options.tabs ?? [
    { id: 1, url: "https://shop.example.test/" },
    { id: 2, url: "https://shop.example.test/cart" },
  ];
  const listeners: MessageListener[] = [];
  const drawnByTab = new Map<number, unknown[]>();
  const extensionId = "a".repeat(32);

  const api = {
    runtime: {
      id: extensionId,
      getURL: (name: string) => `chrome-extension://${extensionId}/${name}`,
      onMessage: {
        addListener: (fn: MessageListener) => {
          listeners.push(fn);
        },
      },
    },
    storage: {
      local: {
        get: () => Promise.resolve({ protection: { status: "unavailable" } }),
      },
    },
    tabs: {
      query: () => Promise.resolve(tabs),
      get: (id: number) => Promise.resolve(tabs.find((tab) => tab.id === id)),
      onRemoved: { addListener: () => {} },
    },
    webNavigation: {
      getFrame: ({ tabId }: { tabId: number }) => {
        const tab = tabs.find((item) => item.id === tabId);
        return Promise.resolve(tab ? { documentId: `doc-${tabId}`, url: tab.url } : null);
      },
      onCommitted: { addListener: () => {} },
      onHistoryStateUpdated: { addListener: () => {} },
    },
    scripting: {
      executeScript: (call: {
        target: { tabId: number; documentIds: string[] };
        args: [unknown];
      }) => {
        const list = drawnByTab.get(call.target.tabId) ?? [];
        list.push(call.args[0]);
        drawnByTab.set(call.target.tabId, list);
        if (options.onExecuteScript) return options.onExecuteScript(call);
        return Promise.resolve([{ frameId: 0, documentId: call.target.documentIds[0] }]);
      },
    },
  };

  const advisory = createProtectionAdvisory(api);
  const sendMessage = (message: unknown, sender: unknown) =>
    new Promise<unknown>((resolve) => {
      for (const listener of listeners) {
        const handled = listener(message, sender, resolve);
        if (handled === true) return;
      }
      resolve(undefined);
    });

  return { advisory, extensionId, drawnByTab, sendMessage };
}

describe('protection advisory acknowledgement rollback and receipt guards (spec/os/browser/protection.md, "A page shows look-alike advice always, unscanned advice only as the build chose, and a mark only for the same finding and a bound owner")', () => {
  it("rolls back acknowledgement and avoids updating other tabs when re-rendering the originating tab fails", async () => {
    let failNextTab1 = false;
    const harness = makeAdvisoryHarness({
      onExecuteScript: (call) => {
        if (call.target.tabId === 1 && failNextTab1) {
          failNextTab1 = false;
          return Promise.reject(new Error("tab script injection failed"));
        }
        return Promise.resolve([{ frameId: 0, documentId: call.target.documentIds[0] }]);
      },
    });
    await harness.advisory.setOwner("acct-1");
    const initial = harness.drawnByTab.get(1)?.at(-1) as { nonce: string; marked: boolean };
    expect(initial.marked).toBe(false);
    const tab2CountBefore = harness.drawnByTab.get(2)?.length ?? 0;

    failNextTab1 = true;
    const reply = await harness.sendMessage(
      { type: "protection-acknowledge", nonce: initial.nonce, marked: true },
      {
        id: harness.extensionId,
        frameId: 0,
        tab: { id: 1 },
        documentId: "doc-1",
        url: "https://shop.example.test/",
      },
    );
    expect(reply).toEqual({ accepted: false });
    expect(harness.drawnByTab.get(2)?.length ?? 0).toBe(tab2CountBefore);

    await harness.advisory.refreshAll();
    const afterRefresh = harness.drawnByTab.get(1)?.at(-1) as { marked: boolean };
    expect(afterRefresh.marked).toBe(false);
  });

  it("handles non-array executeScript receipts gracefully and rolls back unconfirmed acknowledgement", async () => {
    let returnUndefined = false;
    const harness = makeAdvisoryHarness({
      tabs: [{ id: 1, url: "https://shop.example.test/" }],
      onExecuteScript: (call) => {
        if (returnUndefined) {
          returnUndefined = false;
          return Promise.resolve(undefined);
        }
        return Promise.resolve([{ frameId: 0, documentId: call.target.documentIds[0] }]);
      },
    });
    await harness.advisory.setOwner("acct-1");
    const initial = harness.drawnByTab.get(1)?.at(-1) as { nonce: string; marked: boolean };

    returnUndefined = true;
    const reply = await harness.sendMessage(
      { type: "protection-acknowledge", nonce: initial.nonce, marked: true },
      {
        id: harness.extensionId,
        frameId: 0,
        tab: { id: 1 },
        documentId: "doc-1",
        url: "https://shop.example.test/",
      },
    );
    expect(reply).toEqual({ accepted: false });

    await harness.advisory.refreshAll();
    const afterRefresh = harness.drawnByTab.get(1)?.at(-1) as { marked: boolean };
    expect(afterRefresh.marked).toBe(false);
  });

  it("reports accepted: false when setOwner changes the owner while an acknowledgement render is in flight", async () => {
    const releaseTab1 = Promise.withResolvers<void>();
    const tab1Held = Promise.withResolvers<void>();
    let holdNextTab1 = false;
    const harness = makeAdvisoryHarness({
      tabs: [{ id: 1, url: "https://shop.example.test/" }],
      onExecuteScript: async (call) => {
        if (holdNextTab1) {
          holdNextTab1 = false;
          tab1Held.resolve();
          await releaseTab1.promise;
        }
        return [{ frameId: 0, documentId: call.target.documentIds[0] }];
      },
    });
    await harness.advisory.setOwner("acct-1");
    const initial = harness.drawnByTab.get(1)?.at(-1) as { nonce: string; marked: boolean };

    holdNextTab1 = true;
    const ackPromise = harness.sendMessage(
      { type: "protection-acknowledge", nonce: initial.nonce, marked: true },
      {
        id: harness.extensionId,
        frameId: 0,
        tab: { id: 1 },
        documentId: "doc-1",
        url: "https://shop.example.test/",
      },
    );
    await tab1Held.promise;
    const switchPromise = harness.advisory.setOwner("acct-2");
    releaseTab1.resolve();
    const [ackReply] = await Promise.all([ackPromise, switchPromise]);
    expect(ackReply).toEqual({ accepted: false });
    const latest = harness.drawnByTab.get(1)?.at(-1) as { marked: boolean };
    expect(latest.marked).toBe(false);
  });

  it("commits valid acknowledgements to other tabs and rolls back failed undo renders", async () => {
    let failTab1 = false;
    const harness = makeAdvisoryHarness({
      onExecuteScript: (call) => {
        if (call.target.tabId === 1 && failTab1) {
          failTab1 = false;
          return Promise.reject(new Error("undo render failed"));
        }
        return Promise.resolve([{ frameId: 0, documentId: call.target.documentIds[0] }]);
      },
    });
    await harness.advisory.setOwner("acct-1");
    const initial = harness.drawnByTab.get(1)?.at(-1) as { nonce: string; marked: boolean };

    const markReply = await harness.sendMessage(
      { type: "protection-acknowledge", nonce: initial.nonce, marked: true },
      {
        id: harness.extensionId,
        frameId: 0,
        tab: { id: 1 },
        documentId: "doc-1",
        url: "https://shop.example.test/",
      },
    );
    expect(markReply).toEqual({ accepted: true });
    await flushMicrotasks();
    expect((harness.drawnByTab.get(2)?.at(-1) as { marked: boolean }).marked).toBe(true);

    const markedState = harness.drawnByTab.get(1)?.at(-1) as { nonce: string; marked: boolean };
    expect(markedState.marked).toBe(true);
    failTab1 = true;
    const undoReply = await harness.sendMessage(
      { type: "protection-acknowledge", nonce: markedState.nonce, marked: false },
      {
        id: harness.extensionId,
        frameId: 0,
        tab: { id: 1 },
        documentId: "doc-1",
        url: "https://shop.example.test/",
      },
    );
    expect(undoReply).toEqual({ accepted: false });
    await harness.advisory.refreshAll();
    expect((harness.drawnByTab.get(1)?.at(-1) as { marked: boolean }).marked).toBe(true);
  });

  it("does not let a superseded slow tab rollback erase a concurrent same-origin acknowledgement from another tab", async () => {
    const releaseTab1 = Promise.withResolvers<void>();
    const tab1Held = Promise.withResolvers<void>();
    let holdNextTab1 = false;
    const harness = makeAdvisoryHarness({
      onExecuteScript: async (call) => {
        if (call.target.tabId === 1 && holdNextTab1) {
          holdNextTab1 = false;
          tab1Held.resolve();
          await releaseTab1.promise;
        }
        return [{ frameId: 0, documentId: call.target.documentIds[0] }];
      },
    });
    await harness.advisory.setOwner("acct-1");
    const tab1Initial = harness.drawnByTab.get(1)?.at(-1) as { nonce: string; marked: boolean };
    const tab2Initial = harness.drawnByTab.get(2)?.at(-1) as { nonce: string; marked: boolean };
    expect(tab1Initial.marked).toBe(false);
    expect(tab2Initial.marked).toBe(false);

    holdNextTab1 = true;
    const tab1AckPromise = harness.sendMessage(
      { type: "protection-acknowledge", nonce: tab1Initial.nonce, marked: true },
      {
        id: harness.extensionId,
        frameId: 0,
        tab: { id: 1 },
        documentId: "doc-1",
        url: "https://shop.example.test/",
      },
    );
    await tab1Held.promise;

    const tab2Reply = await harness.sendMessage(
      { type: "protection-acknowledge", nonce: tab2Initial.nonce, marked: true },
      {
        id: harness.extensionId,
        frameId: 0,
        tab: { id: 2 },
        documentId: "doc-2",
        url: "https://shop.example.test/cart",
      },
    );
    expect(tab2Reply).toEqual({ accepted: true });

    await flushMicrotasks();
    releaseTab1.resolve();
    const tab1Reply = await tab1AckPromise;
    expect(tab1Reply).toEqual({ accepted: false });

    await harness.advisory.refreshAll();
    expect((harness.drawnByTab.get(1)?.at(-1) as { marked: boolean }).marked).toBe(true);
    expect((harness.drawnByTab.get(2)?.at(-1) as { marked: boolean }).marked).toBe(true);
  });
});
