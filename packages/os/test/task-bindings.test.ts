// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { describe, expect, it } from "vitest";
import { BridgeError } from "../browser/src/protocol.mjs";
import { createTaskBindings } from "../browser/src/task-bindings.mjs";

function makeBindings(urlRef: { current: string | undefined }, clock: { now: number }) {
  const bindings = new Map<string, unknown>();
  const storage = new Map<string, unknown>();
  return createTaskBindings({
    bindings,
    read: (key) => Promise.resolve(storage.get(key)),
    write: (key, value) => {
      storage.set(key, value);
      return Promise.resolve();
    },
    clearGuidance: () => Promise.resolve(),
    getUrl: () => Promise.resolve(urlRef.current),
    validTabId: (value) => typeof value === "string" && /^\d+$/.test(value),
    now: () => clock.now,
  });
}

function baseBinding(overrides: Record<string, unknown> = {}) {
  return {
    tabId: "7",
    bindingRevision: 1,
    actorId: "actor-1",
    accountId: "acct-1",
    agentId: "agent-1",
    taskId: "task-1",
    epoch: 1,
    origin: "https://example.com",
    expiresAt: 2000,
    targets: [{ selector: "#submit", action: "click" }],
    revoked: false,
    ...overrides,
  };
}

const taskContext = {
  actorId: "actor-1",
  accountId: "acct-1",
  agentId: "agent-1",
  taskId: "task-1",
  epoch: 1,
};

async function expectPolicyBlocked(promise: Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BridgeError);
  expect((caught as BridgeError).kind).toBe("POLICY_BLOCKED");
}

describe('task binding origin classification and lease renewal (spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity")', () => {
  it("classifies missing or unparseable tab and navigation URLs as BridgeError POLICY_BLOCKED instead of raw TypeError", async () => {
    const urlRef: { current: string | undefined } = { current: "https://example.com/start" };
    const clock = { now: 1000 };
    const { bind, scope } = makeBindings(urlRef, clock);
    await bind({ type: "task-bind", id: "bind-1", binding: baseBinding() }, () => true);

    urlRef.current = undefined;
    await expectPolicyBlocked(
      scope({ subaction: "snapshot", id: "7", taskContext }),
    );

    urlRef.current = "not-a-valid-url";
    await expectPolicyBlocked(
      scope({ subaction: "snapshot", id: "7", taskContext }),
    );

    urlRef.current = "https://example.com/start";
    await expectPolicyBlocked(
      scope({ subaction: "navigate", id: "7", url: "not-a-url", taskContext }),
    );
  });

  it("allows renewing an expired lease when targets are identical with different object key order", async () => {
    const urlRef: { current: string | undefined } = { current: "https://example.com/start" };
    const clock = { now: 1000 };
    const { bind } = makeBindings(urlRef, clock);
    await bind({ type: "task-bind", id: "bind-1", binding: baseBinding() }, () => true);

    clock.now = 2500;
    const renewed = await bind(
      {
        type: "task-bind",
        id: "bind-2",
        binding: baseBinding({
          bindingRevision: 2,
          expiresAt: 5000,
          targets: [{ action: "click", selector: "#submit" }],
        }),
      },
      () => true,
    );
    expect(renewed).toEqual({
      bound: true,
      bindingRevision: 2,
      tabId: "7",
      taskId: "task-1",
      epoch: 1,
    });
  });

  it("allows renewing an expired lease when origins contain the same set in a different order", async () => {
    const urlRef: { current: string | undefined } = { current: "https://example.com/start" };
    const clock = { now: 1000 };
    const { bind } = makeBindings(urlRef, clock);
    const origin = "https://example.com";
    const other = "https://auth.example.com";
    await bind(
      {
        type: "task-bind",
        id: "bind-1",
        binding: baseBinding({ origin, origins: [origin, other] }),
      },
      () => true,
    );

    clock.now = 2500;
    const renewed = await bind(
      {
        type: "task-bind",
        id: "bind-2",
        binding: baseBinding({
          bindingRevision: 2,
          expiresAt: 5000,
          origin,
          origins: [other, origin],
        }),
      },
      () => true,
    );
    expect(renewed).toEqual({
      bound: true,
      bindingRevision: 2,
      tabId: "7",
      taskId: "task-1",
      epoch: 1,
    });

    clock.now = 5500;
    await expectPolicyBlocked(
      bind(
        {
          type: "task-bind",
          id: "bind-3",
          binding: baseBinding({
            bindingRevision: 3,
            expiresAt: 8000,
            origin,
            origins: [origin, "https://different.example.com"],
          }),
        },
        () => true,
      ),
    );
  });
});
