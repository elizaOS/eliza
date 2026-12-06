// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { afterEach, describe, expect, it } from "vitest";
import { installManualActivity } from "../browser/src/manual-activity.mjs";

const ACTIVITY_KEY = "__elizaManualActivityV1";

function setupPageHarness(
  sendMessage: (payload: unknown) => Promise<unknown>,
) {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const prevDocument = globalThis.document;
  const prevChrome = (globalThis as Record<string, unknown>).chrome;
  const prevHTMLFormElement = (globalThis as Record<string, unknown>)
    .HTMLFormElement;
  const prevHTMLInputElement = (globalThis as Record<string, unknown>)
    .HTMLInputElement;

  class FakeHTMLFormElement {
    elements: unknown[] = [];
  }
  class FakeHTMLInputElement {}

  const fakeDocument = {
    addEventListener(
      type: string,
      fn: (event: unknown) => void,
      options?: { signal?: AbortSignal },
    ) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
      options?.signal?.addEventListener("abort", () => {
        set.delete(fn);
      });
    },
  };

  (globalThis as Record<string, unknown>).document = fakeDocument;
  (globalThis as Record<string, unknown>).chrome = {
    runtime: { sendMessage },
  };
  (globalThis as Record<string, unknown>).HTMLFormElement = FakeHTMLFormElement;
  (globalThis as Record<string, unknown>).HTMLInputElement =
    FakeHTMLInputElement;

  const dispatch = (type: string, event: Record<string, unknown>) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
  };

  const triggerTrustedSubmit = () => {
    dispatch("click", { isTrusted: true });
    dispatch("submit", { isTrusted: true, target: new FakeHTMLFormElement() });
  };

  const cleanup = () => {
    const active = (globalThis as Record<string, unknown>)[ACTIVITY_KEY] as
      | { abort?: () => void }
      | undefined;
    active?.abort?.();
    delete (globalThis as Record<string, unknown>)[ACTIVITY_KEY];
    (globalThis as Record<string, unknown>).document = prevDocument;
    (globalThis as Record<string, unknown>).chrome = prevChrome;
    (globalThis as Record<string, unknown>).HTMLFormElement =
      prevHTMLFormElement;
    (globalThis as Record<string, unknown>).HTMLInputElement =
      prevHTMLInputElement;
  };

  return { triggerTrustedSubmit, cleanup };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe('manual activity listener reinstall tracking (spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity")', () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it("clears confirmed submits from the active controller when reinstalled while sendMessage is in flight", async () => {
    const pendingSend = Promise.withResolvers<unknown>();
    const harness = setupPageHarness(() => pendingSend.promise);
    cleanup = harness.cleanup;

    const expiresAt = Date.now() + 60_000;
    installManualActivity("rev-1", expiresAt);
    harness.triggerTrustedSubmit();

    const duringFlight = installManualActivity("rev-2", expiresAt);
    expect(duringFlight.unconfirmed).toHaveLength(1);
    expect(duringFlight.refused).toEqual([]);
    expect(duringFlight.captureGap).toBe(false);

    pendingSend.resolve({ recorded: true });
    await flushMicrotasks();

    const afterConfirm = installManualActivity("rev-3", expiresAt);
    expect(afterConfirm.unconfirmed).toEqual([]);
    expect(afterConfirm.refused).toEqual([]);
    expect(afterConfirm.captureGap).toBe(false);
  });

  it("records refused submits on the active controller when reinstalled while sendMessage is in flight", async () => {
    const pendingSend = Promise.withResolvers<unknown>();
    const harness = setupPageHarness(() => pendingSend.promise);
    cleanup = harness.cleanup;

    const expiresAt = Date.now() + 60_000;
    installManualActivity("rev-1", expiresAt);
    harness.triggerTrustedSubmit();

    const duringFlight = installManualActivity("rev-2", expiresAt);
    expect(duringFlight.unconfirmed).toHaveLength(1);
    const [eventId] = duringFlight.unconfirmed;

    pendingSend.resolve({ recorded: false });
    await flushMicrotasks();

    const afterRefusal = installManualActivity("rev-3", expiresAt);
    expect(afterRefusal.unconfirmed).toEqual([]);
    expect(afterRefusal.refused).toEqual([eventId]);
    expect(afterRefusal.captureGap).toBe(true);
  });
});
