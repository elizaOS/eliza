// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { describe, expect, it } from "vitest";
import { createManualActivity } from "../browser/src/manual-activity.mjs";

const binding = {
  actorId: "actor", accountId: "account", agentId: "agent", taskId: "task",
  tabId: "7", epoch: 1, bindingRevision: 3, origin: "https://example.com",
  revoked: false, expiresAt: Date.now() + 60000,
};
const sender = { tab: { id: 7 }, id: "ext", frameId: 0, documentId: "doc", url: "https://example.com/form" };

function activity() {
  const stored = {};
  const api = {
    runtime: { id: "ext" },
    storage: { local: {
      get: async (key) => ({ [key]: stored[key] }),
      set: async (entries) => Object.assign(stored, entries),
    } },
  };
  return createManualActivity(api, () => binding);
}

describe("manual activity event id (spec/os/browser/chromium.md)", () => {
  it("records only a uuid-shaped event id", async () => {
    const manual = activity();
    await expect(manual.record(
      { type: "task-manual-activity", kind: "form-submit", eventId: "-".repeat(36), bindingRevision: 3 },
      sender,
    )).rejects.toThrow();
    await expect(manual.record(
      { type: "task-manual-activity", kind: "form-submit", eventId: "123e4567-e89b-42d3-a456-426614174000", bindingRevision: 3 },
      sender,
    )).resolves.toMatchObject({ recorded: true });
  });
});
