// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { expect, it } from "vitest";
import { executeCommand } from "../browser/src/commands.mjs";

it("a hyphen-only snapshot id is stale and a real snapshot selector is acted on (spec/os/browser/chromium.md, 'Story: Use the owned browser only with its expected identity')", async () => {
  const api = { tabs: { get: () => Promise.resolve({ id: 4, url: "https://example.com/", status: "complete" }) }, scripting: { executeScript: () => Promise.resolve([{ result: { dispatched: true } }]) } };
  await expect(executeCommand(api, { subaction: "click", id: "4", selector: `${"-".repeat(36)}:0:1` })).rejects.toThrow();
  await expect(executeCommand(api, { subaction: "click", id: "4", selector: "123e4567-e89b-42d3-a456-426614174000:0:1" })).resolves.toMatchObject({ dispatched: true });
});
