// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { afterEach, describe, expect, it } from "vitest";
import {
  createManualActivity,
  installManualActivity,
} from "../browser/src/manual-activity.mjs";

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
  class FakeHTMLInputElement {
    type = "text";
    name = "";
    id = "";
    autocomplete = "";
    inputMode = "";
    maxLength = -1;
    form: unknown = null;
    constructor(props: Record<string, unknown> = {}) {
      Object.assign(this, props);
    }
    getAttribute() {
      return null;
    }
    closest(selector: string) {
      return selector === "form" ? this.form : null;
    }
  }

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

  const makeForm = (fields: Record<string, unknown>[] = []) => {
    const form = new FakeHTMLFormElement();
    form.elements = fields.map(
      (props) => new FakeHTMLInputElement({ ...props, form }),
    );
    return form;
  };

  const triggerTrustedSubmit = () => {
    const form = makeForm();
    const button = new FakeHTMLInputElement({ type: "submit", form });
    dispatch("click", { isTrusted: true, target: button });
    dispatch("submit", { isTrusted: true, target: form });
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

  return { triggerTrustedSubmit, cleanup, dispatch, makeForm, FakeHTMLInputElement };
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

  function startInFlightSubmit() {
    const pendingSend = Promise.withResolvers<unknown>();
    const harness = setupPageHarness(() => pendingSend.promise);
    cleanup = harness.cleanup;
    const expiresAt = Date.now() + 60_000;
    installManualActivity("rev-1", expiresAt);
    harness.triggerTrustedSubmit();
    const duringFlight = installManualActivity("rev-2", expiresAt);
    expect(duringFlight.unconfirmed).toHaveLength(1);
    return { pendingSend, expiresAt, duringFlight };
  }

  it("clears confirmed submits from the active controller when reinstalled while sendMessage is in flight", async () => {
    const { pendingSend, expiresAt, duringFlight } = startInFlightSubmit();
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
    const { pendingSend, expiresAt, duringFlight } = startInFlightSubmit();
    const [eventId] = duringFlight.unconfirmed;

    pendingSend.resolve({ recorded: false });
    await flushMicrotasks();

    const afterRefusal = installManualActivity("rev-3", expiresAt);
    expect(afterRefusal.unconfirmed).toEqual([]);
    expect(afterRefusal.refused).toEqual([eventId]);
    expect(afterRefusal.captureGap).toBe(true);
  });
});

describe("manual activity journal records only the submit the person made", () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it("does not journal a script submit armed only by an unrelated click or a typed space, and marks a name-only sign-in form as credential", () => {
    const sent: Record<string, unknown>[] = [];
    const harness = setupPageHarness((payload) => {
      sent.push(payload as Record<string, unknown>);
      return Promise.resolve({ recorded: true });
    });
    cleanup = harness.cleanup;
    installManualActivity("rev-1", Date.now() + 60_000);
    const form = harness.makeForm([
      { type: "text", name: "username" },
      { type: "text", name: "otp", inputMode: "numeric" },
    ]);

    // A click outside any form, then a script-driven submit.
    harness.dispatch("click", { isTrusted: true, target: { tagName: "DIV" } });
    harness.dispatch("submit", { isTrusted: true, target: form });
    expect(sent).toHaveLength(0);

    // A space typed into a text field of the form itself.
    const field = (form.elements as unknown[])[0];
    harness.dispatch("keydown", { isTrusted: true, key: " ", target: field });
    harness.dispatch("submit", { isTrusted: true, target: form });
    expect(sent).toHaveLength(0);

    // The person activates this form and submits it: journaled, and the
    // username + one-time-code shape marks it credential without any
    // password field or autocomplete attribute.
    const button = new harness.FakeHTMLInputElement({ type: "submit", form });
    harness.dispatch("click", { isTrusted: true, target: button });
    harness.dispatch("submit", { isTrusted: true, target: form });
    expect(sent).toHaveLength(1);
    expect(sent[0].credential).toBe(true);
    expect(sent[0].eventId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it("refuses a non-UUID event id and reads a record that landed during the read", async () => {
    const store: Record<string, unknown> = {};
    const binding = {
      tabId: "1",
      actorId: "a",
      accountId: "b",
      agentId: "c",
      taskId: "d",
      bindingRevision: 7,
      epoch: 1,
      origin: "https://example.com",
      expiresAt: Date.now() + 60_000,
      revoked: false,
    };
    const api = {
      runtime: { id: "ext" },
      storage: {
        local: {
          get: async (key: string) => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return { [key]: store[key] };
          },
          set: async (obj: Record<string, unknown>) => {
            Object.assign(store, obj);
          },
        },
      },
    };
    const sender = {
      tab: { id: 1 },
      id: "ext",
      frameId: 0,
      documentId: "doc1",
      url: "https://example.com/form",
    };
    const message = (eventId: string) => ({
      type: "task-manual-activity",
      kind: "form-submit",
      eventId,
      bindingRevision: 7,
    });
    const journal = createManualActivity(api, () => binding);

    await expect(
      journal.record(message("-".repeat(36)), sender),
    ).rejects.toThrow();

    const reading = journal.read(binding);
    const recording = journal.record(
      message("123e4567-e89b-12d3-a456-426614174000"),
      sender,
    );
    const [readResult, recordResult] = await Promise.all([
      reading,
      recording,
    ]);
    expect(recordResult.recorded).toBe(true);
    expect(readResult.events).toHaveLength(1);
  });

  it("one activation journals one submit, and a focus click does not arm", async () => {
    const sent: Record<string, unknown>[] = [];
    const harness = setupPageHarness(async (payload) => {
      sent.push(payload as Record<string, unknown>);
      return { recorded: true };
    });
    cleanup = harness.cleanup;
    installManualActivity("rev-1", Date.now() + 60_000);
    const form = harness.makeForm([{ type: "text", name: "q" }]);
    const field = (form.elements as unknown[])[0];
    const button = new harness.FakeHTMLInputElement({
      type: "submit",
      form,
    });

    // A click that only focuses a field does not arm the journal for a
    // script submit.
    harness.dispatch("click", { isTrusted: true, target: field });
    harness.dispatch("submit", { isTrusted: true, target: form });
    expect(sent).toHaveLength(0);

    // The person's submit is journaled once; a second script submit of
    // the same form inside the window is not.
    harness.dispatch("click", { isTrusted: true, target: button });
    harness.dispatch("submit", { isTrusted: true, target: form });
    harness.dispatch("submit", { isTrusted: true, target: form });
    expect(sent).toHaveLength(1);

    // A fresh activation journals the next real submit again.
    harness.dispatch("click", { isTrusted: true, target: button });
    harness.dispatch("submit", { isTrusted: true, target: form });
    expect(sent).toHaveLength(2);
  });
});
