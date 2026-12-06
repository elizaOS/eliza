// spec/os/browser/pageCommands.md, "Story: Run a website task step only on the page it was planned for"
import { describe, expect, it } from "vitest";
import { BridgeError } from "../browser/src/protocol.mjs";
import { createSurfaceTaskHandler } from "../browser/src/surface-task-handler.mjs";

const future = () => Date.now() + 60_000;

function makeBindMessage(overrides: Record<string, unknown> = {}) {
  return {
    type: "task-bind",
    id: "bind-1",
    binding: {
      bindingRevision: 1,
      tabId: "page-1",
      actorId: "actor-1",
      accountId: "acct-1",
      agentId: "agent-1",
      taskId: "task-1",
      epoch: 1,
      origin: "https://shop.example",
      expiresAt: future(),
      revoked: false,
      targets: [{ selector: "button#buy", action: "click" }],
      ...overrides,
    },
  };
}

describe('surface-task-handler URL parsing and vanished page guards (spec/os/browser/pageCommands.md, "Story: Run a website task step only on the page it was planned for")', () => {
  it("returns null from current-page when the selected page URL is empty or invalid instead of throwing TypeError", async () => {
    let selectedUrl: string | undefined = "";
    const handler = createSurfaceTaskHandler({
      getPage: () => Promise.resolve({ id: "page-1", url: selectedUrl as string, title: "Loading", isCurrent: () => true }),
      listPages: () => Promise.resolve([]),
      control: () => Promise.resolve({}),
      cleanup: () => Promise.resolve({ visible: false }),
      isCurrent: () => true,
    });
    try {
      expect(await handler({ type: "current-page", id: "q-empty" })).toBeNull();
      selectedUrl = "not-a-valid-url";
      expect(await handler({ type: "current-page", id: "q-invalid" })).toBeNull();
      selectedUrl = undefined;
      expect(await handler({ type: "current-page", id: "q-undef" })).toBeNull();
    } finally {
      await handler.close();
    }
  });

  it("throws BridgeError(INCOMPLETE_SNAPSHOT) instead of raw TypeError when snapshot reply URL is missing or invalid", async () => {
    const page = { id: "page-1", url: "https://shop.example/checkout", title: "Checkout", isCurrent: () => true };
    const handler = createSurfaceTaskHandler({
      getPage: () => Promise.resolve(page),
      listPages: () => Promise.resolve([{ id: "page-1" }]),
      control: () =>
        Promise.resolve({
          frameScope: "main",
          documentId: "doc-1",
          result: {
            complete: true,
            snapshotId: "00000000-0000-4000-8000-000000000001",
            url: "invalid-snapshot-url",
            elements: [],
            blockers: [],
          },
        }),
      cleanup: () => Promise.resolve({ visible: false }),
      isCurrent: () => true,
    });
    try {
      await handler(makeBindMessage());
      const err = await handler({
        type: "command",
        id: "snap-1",
        command: {
          subaction: "snapshot",
          id: "page-1",
          taskContext: { actorId: "actor-1", accountId: "acct-1", agentId: "agent-1", taskId: "task-1", epoch: 1 },
        },
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BridgeError);
      expect((err as BridgeError).kind).toBe("INCOMPLETE_SNAPSHOT");
    } finally {
      await handler.close();
    }
  });

  it("throws BridgeError(STALE_REF) instead of raw TypeError when getPage returns null during guidance executeScript", async () => {
    let getCount = 0;
    const page = { id: "page-1", url: "https://shop.example/checkout", title: "Checkout", isCurrent: () => true };
    const handler = createSurfaceTaskHandler({
      getPage: () => {
        getCount += 1;
        return Promise.resolve(getCount <= 3 ? page : undefined);
      },
      listPages: () => Promise.resolve([{ id: "page-1" }]),
      control: () =>
        Promise.resolve({
          frameScope: "main",
          documentId: "doc-1",
          result: {
            complete: true,
            snapshotId: "00000000-0000-4000-8000-000000000001",
            url: "https://shop.example/checkout",
            elements: [],
            blockers: [],
          },
        }),
      cleanup: () => Promise.resolve({ visible: false }),
      isCurrent: () => true,
    });
    try {
      await handler(makeBindMessage());
      await handler({
        type: "command",
        id: "snap-ok",
        command: {
          subaction: "snapshot",
          id: "page-1",
          taskContext: { actorId: "actor-1", accountId: "acct-1", agentId: "agent-1", taskId: "task-1", epoch: 1 },
        },
      });
      const err = await handler({
        type: "task-guide",
        id: "guide-1",
        guidance: {
          tabId: "page-1",
          taskContext: { actorId: "actor-1", accountId: "acct-1", agentId: "agent-1", taskId: "task-1", epoch: 1 },
          revision: 1,
          kind: "show",
          stepId: "step-1",
          selector: "00000000-0000-4000-8000-000000000001:0:1",
          text: "Review this button.",
          expiresAt: future(),
        },
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BridgeError);
      expect((err as BridgeError).kind).toBe("STALE_REF");
    } finally {
      await handler.close();
    }
  });
});
