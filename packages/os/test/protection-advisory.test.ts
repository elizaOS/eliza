// spec/os/browser/protection.md, "A page shows look-alike advice always, unscanned advice only as the build chose, and a mark only for the same finding and a bound owner"
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";
import { createProtectionAdvisory, renderProtectionAdvisory } from "../browser/protection/advisory.mjs";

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
  function ackTab1(harness: ReturnType<typeof makeAdvisoryHarness>, nonce: string, marked = true) {
    return harness.sendMessage(
      { type: "protection-acknowledge", nonce, marked },
      {
        id: harness.extensionId,
        frameId: 0,
        tab: { id: 1 },
        documentId: "doc-1",
        url: "https://shop.example.test/",
      },
    );
  }

  function makeHoldableTab1Harness(tabs?: Array<{ id: number; url: string }>) {
    const releaseTab1 = Promise.withResolvers<void>();
    const tab1Held = Promise.withResolvers<void>();
    let holdNextTab1 = false;
    const harness = makeAdvisoryHarness({
      ...(tabs === undefined ? {} : { tabs }),
      onExecuteScript: async (call) => {
        if ((tabs !== undefined || call.target.tabId === 1) && holdNextTab1) {
          holdNextTab1 = false;
          tab1Held.resolve();
          await releaseTab1.promise;
        }
        return [{ frameId: 0, documentId: call.target.documentIds[0] }];
      },
    });
    return { harness, releaseTab1, tab1Held, holdNext: () => { holdNextTab1 = true; } };
  }

  function makeFailableTab1Harness(errorMessage: string) {
    let failNext = false;
    const harness = makeAdvisoryHarness({
      onExecuteScript: (call) => {
        if (call.target.tabId === 1 && failNext) {
          failNext = false;
          return Promise.reject(new Error(errorMessage));
        }
        return Promise.resolve([{ frameId: 0, documentId: call.target.documentIds[0] }]);
      },
    });
    return { harness, failNext: () => { failNext = true; } };
  }

  it("rolls back acknowledgement and avoids updating other tabs when re-rendering the originating tab fails", async () => {
    const { harness, failNext } = makeFailableTab1Harness("tab script injection failed");
    await harness.advisory.setOwner("acct-1");
    const initial = harness.drawnByTab.get(1)?.at(-1) as { nonce: string; marked: boolean };
    expect(initial.marked).toBe(false);
    const tab2CountBefore = harness.drawnByTab.get(2)?.length ?? 0;

    failNext();
    const reply = await ackTab1(harness, initial.nonce, true);
    expect(reply).toEqual({ accepted: false });
    expect(harness.drawnByTab.get(2)?.length ?? 0).toBe(tab2CountBefore);
    const retry = harness.drawnByTab.get(1)?.at(-1) as { nonce: string; marked: boolean };
    expect(retry.marked).toBe(false);
    expect(retry.nonce).not.toBe(initial.nonce);
    expect(await ackTab1(harness, initial.nonce)).toBeUndefined();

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
    const reply = await ackTab1(harness, initial.nonce, true);
    expect(reply).toEqual({ accepted: false });

    await harness.advisory.refreshAll();
    const afterRefresh = harness.drawnByTab.get(1)?.at(-1) as { marked: boolean };
    expect(afterRefresh.marked).toBe(false);
  });

  it("reports accepted: false when setOwner changes the owner while an acknowledgement render is in flight", async () => {
    const { harness, releaseTab1, tab1Held, holdNext } = makeHoldableTab1Harness([{ id: 1, url: "https://shop.example.test/" }]);
    await harness.advisory.setOwner("acct-1");
    const initial = harness.drawnByTab.get(1)?.at(-1) as { nonce: string; marked: boolean };

    holdNext();
    const ackPromise = ackTab1(harness, initial.nonce, true);
    await tab1Held.promise;
    const switchPromise = harness.advisory.setOwner("acct-2");
    releaseTab1.resolve();
    const [ackReply] = await Promise.all([ackPromise, switchPromise]);
    expect(ackReply).toEqual({ accepted: false });
    const latest = harness.drawnByTab.get(1)?.at(-1) as { marked: boolean };
    expect(latest.marked).toBe(false);
  });

  it('Mark and undo the visible advice as its owner (spec/os/browser/protection.md, "Story: Check a site against the lists this device has loaded")', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const url = "https://shop.example.test/";
      await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Shop</title>" }));
      await page.goto(url);
      let failures = 0;
      const refused = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let hold = false;
      const harness = makeAdvisoryHarness({
        tabs: [{ id: 1, url }],
        onExecuteScript: async ({ target, args }) => {
          if (failures > 0) {
            failures--;
            return [];
          }
          await page.evaluate(renderProtectionAdvisory, args[0]);
          return [{ frameId: 0, documentId: target.documentIds[0] }];
        },
      });
      await page.exposeFunction("sendCommand", async (message: unknown) => {
        const reply = await harness.sendMessage(message, {
          id: harness.extensionId, frameId: 0, tab: { id: 1 }, documentId: "doc-1", url,
        });
        if (hold) {
          refused.resolve();
          await release.promise;
        }
        return reply;
      });
      await page.evaluate(() => {
        const sendMessage: unknown = Reflect.get(globalThis, "sendCommand");
        if (typeof sendMessage !== "function") throw Error("Missing advisory boundary");
        Object.assign(globalThis, { chrome: { runtime: { sendMessage } } });
      });
      await harness.advisory.refreshAll();
      const control = await page.evaluateHandle(() => {
        const advisory: unknown = Reflect.get(globalThis, "__elizaProtectionAdvisory");
        if (!advisory || typeof advisory !== "object" || !("shadow" in advisory)) throw Error("Missing advisory");
        const { shadow } = advisory;
        if (!(shadow instanceof ShadowRoot)) throw Error("Missing advisory");
        const link = `[data-story='spec/os/browser/protection.md, "Story: Check a site against the lists this device has loaded"'][data-quint="pageAdvice"]`;
        const button = shadow.querySelector("button" + link);
        if (!(button instanceof HTMLButtonElement) || !shadow.querySelector('[role="status"]' + link)) throw Error("Missing linked advice");
        return button;
      });
      const status = () => control.evaluate((button) => button.parentElement?.querySelector('[role="status"]')?.textContent);
      expect(await control.isDisabled()).toBe(true);
      await harness.advisory.setOwner("acct-1");
      expect(await control.innerText()).toBe("Mark as not suspicious");
      failures = 1;
      await control.click();
      await expect.poll(status).toContain("That choice could not be saved");
      expect(await control.innerText()).toBe("Mark as not suspicious");
      await control.click();
      await expect.poll(() => control.innerText()).toBe("Undo");
      expect(await status()).toContain("Marked as not suspicious");
      await control.click();
      await expect.poll(() => control.innerText()).toBe("Mark as not suspicious");
      expect(await status()).toContain("Protection lists are unavailable");
      failures = 2;
      await control.click();
      await expect.poll(status).toContain("That choice could not be saved");
      expect(await control.isDisabled()).toBe(true);
      await harness.advisory.refreshAll();
      expect(await control.isEnabled()).toBe(true);
      await harness.advisory.setOwner("acct-2");
      expect(await status()).toContain("Protection lists are unavailable");
      failures = 1;
      hold = true;
      try {
        await control.click();
        await refused.promise;
        await harness.advisory.setOwner("acct-3");
      } finally {
        release.resolve();
      }
      await expect.poll(() => control.isEnabled()).toBe(true);
      expect(await status()).toContain("Protection lists are unavailable");
      await harness.advisory.setOwner(null);
      expect(await control.isDisabled()).toBe(true);
    } finally {
      await browser.close();
    }
  });

  it("commits valid acknowledgements to other tabs and rolls back failed undo renders", async () => {
    const { harness, failNext } = makeFailableTab1Harness("undo render failed");
    await harness.advisory.setOwner("acct-1");
    const initial = harness.drawnByTab.get(1)?.at(-1) as { nonce: string; marked: boolean };

    const markReply = await ackTab1(harness, initial.nonce, true);
    expect(markReply).toEqual({ accepted: true });
    await flushMicrotasks();
    expect((harness.drawnByTab.get(2)?.at(-1) as { marked: boolean }).marked).toBe(true);

    const markedState = harness.drawnByTab.get(1)?.at(-1) as { nonce: string; marked: boolean };
    expect(markedState.marked).toBe(true);
    failNext();
    const undoReply = await ackTab1(harness, markedState.nonce, false);
    expect(undoReply).toEqual({ accepted: false });
    await harness.advisory.refreshAll();
    expect((harness.drawnByTab.get(1)?.at(-1) as { marked: boolean }).marked).toBe(true);
  });

  it("refreshes both tabs from the last accepted mark while a change is pending", async () => {
    for (const marked of [false, true]) {
      const { harness, releaseTab1, tab1Held, holdNext } = makeHoldableTab1Harness();
      await harness.advisory.setOwner("acct-1");
      const latest = (id: number) => harness.drawnByTab.get(id)?.at(-1) as { nonce: string; marked: boolean };
      if (marked) {
        expect(await ackTab1(harness, latest(1).nonce, true)).toEqual({ accepted: true });
        await flushMicrotasks();
      }
      holdNext();
      const pending = ackTab1(harness, latest(1).nonce, !marked);
      await tab1Held.promise;
      const refresh = harness.advisory.refreshAll();
      await flushMicrotasks();
      releaseTab1.resolve();
      const [reply] = await Promise.all([pending, refresh]);
      expect([reply, latest(1).marked, latest(2).marked]).toEqual([{ accepted: false }, marked, marked]);
    }
  });

  it("does not let a superseded slow tab rollback erase a concurrent same-origin acknowledgement from another tab", async () => {
    const { harness, releaseTab1, tab1Held, holdNext } = makeHoldableTab1Harness();
    await harness.advisory.setOwner("acct-1");
    const tab1Initial = harness.drawnByTab.get(1)?.at(-1) as { nonce: string; marked: boolean };
    const tab2Initial = harness.drawnByTab.get(2)?.at(-1) as { nonce: string; marked: boolean };
    expect(tab1Initial.marked).toBe(false);
    expect(tab2Initial.marked).toBe(false);

    holdNext();
    const tab1AckPromise = ackTab1(harness, tab1Initial.nonce, true);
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
