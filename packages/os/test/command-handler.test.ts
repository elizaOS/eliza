// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { describe, expect, it } from "vitest";
import { createCommandHandler } from "../browser/src/command-handler.mjs";

function makeHandlerHarness(options: {
  manualActivityResult?: unknown;
} = {}) {
  const storage = new Map<string, unknown>();
  const sent: unknown[] = [];
  let scriptCalls = 0;

  const browser = {
    runtime: { id: "a".repeat(32) },
    storage: {
      local: {
        get: (key: string) => Promise.resolve({ [key]: storage.get(key) }),
        set: (entries: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(entries)) storage.set(k, v);
          return Promise.resolve();
        },
      },
    },
    tabs: {
      get: (id: number) =>
        Promise.resolve({
          id,
          url: "https://example.com/checkout",
          status: "complete",
        }),
    },
    webNavigation: {
      getAllFrames: () =>
        Promise.resolve([
          {
            frameId: 0,
            documentId: "doc-1",
            documentLifecycle: "active",
            errorOccurred: false,
          },
        ]),
    },
    scripting: {
      executeScript: (call: { func: { name?: string } }) => {
        scriptCalls++;
        if (call.func?.name === "pageCommand") {
          return Promise.resolve([
            {
              frameId: 0,
              documentId: "doc-1",
              result: {
                complete: true,
                elements: [],
                blockers: [],
              },
            },
          ]);
        }
        if (call.func?.name === "installManualActivity") {
          return Promise.resolve(options.manualActivityResult);
        }
        return Promise.resolve([{ frameId: 0, documentId: "doc-1", result: { visible: false } }]);
      },
    },
  };

  const handler = createCommandHandler(browser);
  const sender = {
    send: (message: unknown) => {
      sent.push(message);
      return Promise.resolve();
    },
  };

  return { handler, sender, sent, getScriptCalls: () => scriptCalls };
}

function validBindMessage(id = "bind-1") {
  return {
    type: "task-bind",
    id,
    binding: {
      tabId: "7",
      bindingRevision: 1,
      actorId: "actor-1",
      accountId: "acct-1",
      agentId: "agent-1",
      taskId: "task-1",
      epoch: 1,
      origin: "https://example.com",
      expiresAt: Date.now() + 60_000,
      targets: [{ selector: "#submit", action: "click" }],
      revoked: false,
    },
  };
}

const taskSnapshotCommand = (id: string) => ({
  type: "command",
  id,
  command: {
    subaction: "snapshot",
    id: "7",
    taskContext: {
      actorId: "actor-1",
      accountId: "acct-1",
      agentId: "agent-1",
      taskId: "task-1",
      epoch: 1,
    },
  },
});

describe('command handler manual-activity receipts and reply IDs (spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity")', () => {
  it("marks manualActivity.captureGap true when installManualActivity returns no installed confirmation", async () => {
    const { handler, sender, sent } = makeHandlerHarness({
      manualActivityResult: [{ frameId: 0, result: null }],
    });
    await handler(validBindMessage(), sender, () => true);
    await handler(taskSnapshotCommand("snap-1"), sender, () => true);

    const reply = sent.at(-1) as {
      ok: boolean;
      result?: { frames: Array<{ frameId: number; manualActivity?: { captureGap: boolean } }> };
    };
    expect(reply.ok).toBe(true);
    expect(reply.result?.frames[0]?.manualActivity?.captureGap).toBe(true);
  });

  it("handles non-array installManualActivity executeScript receipts as captureGap true instead of UNCERTAIN_OUTCOME", async () => {
    const { handler, sender, sent } = makeHandlerHarness({
      manualActivityResult: undefined,
    });
    await handler(validBindMessage(), sender, () => true);
    await handler(taskSnapshotCommand("snap-2"), sender, () => true);

    const reply = sent.at(-1) as {
      ok: boolean;
      result?: { frames: Array<{ frameId: number; manualActivity?: { captureGap: boolean } }> };
    };
    expect(reply.ok).toBe(true);
    expect(reply.result?.frames[0]?.manualActivity?.captureGap).toBe(true);
  });

  it("keeps captureGap false when installManualActivity confirms installation with no gaps", async () => {
    const { handler, sender, sent } = makeHandlerHarness({
      manualActivityResult: [
        {
          frameId: 0,
          result: { installed: true, captureGap: false, refused: [], unconfirmed: [] },
        },
      ],
    });
    await handler(validBindMessage(), sender, () => true);
    await handler(taskSnapshotCommand("snap-3"), sender, () => true);

    const reply = sent.at(-1) as {
      ok: boolean;
      result?: { frames: Array<{ frameId: number; manualActivity?: { captureGap: boolean } }> };
    };
    expect(reply.ok).toBe(true);
    expect(reply.result?.frames[0]?.manualActivity?.captureGap).toBe(false);
  });

  it("sanitizes non-string message IDs to 'invalid' in task-bind and task-guide error replies", async () => {
    const { handler, sender, sent } = makeHandlerHarness();
    await handler({ type: "task-bind", id: 12345, binding: null }, sender, () => true);
    const bindReply = sent.at(-1) as { id: unknown; ok: boolean };
    expect(bindReply.ok).toBe(false);
    expect(bindReply.id).toBe("invalid");

    await handler({ type: "task-guide", id: { bad: true } }, sender, () => true);
    const guideReply = sent.at(-1) as { id: unknown; ok: boolean };
    expect(guideReply.ok).toBe(false);
    expect(guideReply.id).toBe("invalid");
  });
});
