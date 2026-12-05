// spec/os/browser/pageCommands.md, "Story: Run a website task step only on the page it was planned for"
import { describe, expect, it } from "vitest";
import { BridgeError } from "../browser/src/protocol.mjs";
import { createTaskGuidance } from "../browser/src/task-guidance.mjs";

const future = () => Date.now() + 60_000;

function makeApi(executeScriptImpl: (opts: unknown) => Promise<unknown>) {
  const store = new Map<string, unknown>();
  return {
    runtime: { id: "ext-1" },
    storage: {
      local: {
        get: async (key: string) => ({ [key]: store.get(key) }),
        set: async (vals: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(vals)) store.set(k, v);
        },
      },
    },
    tabs: { query: async () => [{ id: 7 }] },
    scripting: { executeScript: executeScriptImpl },
  };
}

function makeAuthorize() {
  return async () => ({
    current: () => true,
    command: {
      taskPolicy: {
        guidanceScope: "scope-1",
        origin: "https://shop.example",
        expiresAt: future(),
        assistantName: "Eliza",
      },
    },
  });
}

describe('task-guidance sender URL and script result guards (spec/os/browser/pageCommands.md, "Story: Run a website task step only on the page it was planned for")', () => {
  it("throws BridgeError(STALE_REF) instead of raw TypeError when dismiss() receives a missing or invalid sender.url", async () => {
    const api = makeApi(async () => [{ documentId: "doc-1", result: { accepted: true, visible: false } }]);
    const guidance = createTaskGuidance(api, makeAuthorize());
    await guidance.handle(
      {
        type: "task-guide",
        id: "g-show-1",
        guidance: {
          tabId: "7",
          taskContext: { taskId: "task-1", epoch: 1 },
          revision: 1,
          kind: "show",
          stepId: "step-1",
          selector: "00000000-0000-4000-8000-000000000001:0:1",
          text: "Review this button.",
          expiresAt: future(),
        },
      },
      () => true,
    );
    const badSender = { id: "ext-1", frameId: 0, documentId: "doc-1", tab: { id: 7 }, url: "not-a-url" };
    let caught: unknown;
    try {
      guidance.dismiss({ type: "task-guide-dismiss", guideId: "scope-1:step-1" }, badSender);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BridgeError);
    expect((caught as BridgeError).kind).toBe("STALE_REF");
  });

  it("throws BridgeError(STALE_REF) instead of raw TypeError when answer() receives a missing or invalid sender.url", async () => {
    let capturedAnswerKey = "";
    const api = makeApi(async (opts: unknown) => {
      const req = (opts as { args?: Array<{ answerKey?: string }> }).args?.[0];
      if (req?.answerKey) capturedAnswerKey = req.answerKey;
      return [{ documentId: "doc-1", result: { accepted: true, visible: false } }];
    });
    const guidance = createTaskGuidance(api, makeAuthorize());
    await guidance.handle(
      {
        type: "task-guide",
        id: "g-offer-1",
        guidance: {
          tabId: "7",
          taskContext: { taskId: "task-1", epoch: 1 },
          revision: 1,
          kind: "show",
          stepId: "step-offer",
          selector: "00000000-0000-4000-8000-000000000001:0:1",
          text: "Choose an option.",
          tone: "offer",
          answers: [{ id: "yes", kind: "primary", text: "Yes" }],
          expiresAt: future(),
        },
      },
      () => true,
    );
    const badSender = { id: "ext-1", frameId: 0, documentId: "doc-1", tab: { id: 7 }, url: undefined };
    let caught: unknown;
    try {
      guidance.answer(
        { type: "task-guide-answer", guideId: "scope-1:step-offer", answerKey: capturedAnswerKey, answerId: "yes" },
        badSender,
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BridgeError);
    expect((caught as BridgeError).kind).toBe("STALE_REF");
  });

  it("throws BridgeError(STALE_REF) instead of raw TypeError when executeScript resolves to undefined in handle()", async () => {
    let call = 0;
    const api = makeApi(async () => {
      call += 1;
      if (call === 1) return undefined;
      return [{ documentId: "doc-1", result: { visible: false } }];
    });
    const guidance = createTaskGuidance(api, makeAuthorize());
    const err = await guidance
      .handle(
        {
          type: "task-guide",
          id: "g-undef-1",
          guidance: {
            tabId: "7",
            taskContext: { taskId: "task-1", epoch: 1 },
            revision: 1,
            kind: "show",
            stepId: "step-2",
            selector: "00000000-0000-4000-8000-000000000001:0:1",
            text: "Review.",
            expiresAt: future(),
          },
        },
        () => true,
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BridgeError);
    expect((err as BridgeError).kind).toBe("STALE_REF");
  });
});
