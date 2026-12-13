// spec/browser/manualActivity.md, "Story: Record a manual form submit without its values"
import { expect, it } from "vitest";
import { createManualActivity } from "../browser/src/manual-activity.mjs";

it("a hyphen-only event id or an unreadable expiry records nothing and a real submit records (spec/browser/manualActivity.md, 'Story: Record a manual form submit without its values')", async () => {
  const saved: Record<string, unknown> = {};
  const api = { runtime: { id: "ext" }, storage: { local: { get: (key: string) => Promise.resolve({ [key]: saved[key] }), set: (value: Record<string, unknown>) => { Object.assign(saved, value); return Promise.resolve(); } } } };
  const binding = { actorId: "a", accountId: "b", agentId: "c", taskId: "d", tabId: "1", bindingRevision: 1, epoch: 1, origin: "https://example.com", expiresAt: Date.now() + 60000 };
  const sender = { id: "ext", frameId: 0, documentId: "doc", url: "https://example.com/form", tab: { id: 1 } };
  const activity = createManualActivity(api, () => binding);
  await expect(activity.record({ type: "task-manual-activity", kind: "form-submit", eventId: "-".repeat(36), bindingRevision: 1 }, sender)).rejects.toThrow();
  const unreadable = createManualActivity(api, () => ({ ...binding, expiresAt: Number.NaN }));
  await expect(unreadable.record({ type: "task-manual-activity", kind: "form-submit", eventId: "123e4567-e89b-42d3-a456-426614174000", bindingRevision: 1 }, sender)).rejects.toThrow();
  await expect(activity.record({ type: "task-manual-activity", kind: "form-submit", eventId: "123e4567-e89b-42d3-a456-426614174000", bindingRevision: 1 }, sender)).resolves.toMatchObject({ recorded: true });
});
