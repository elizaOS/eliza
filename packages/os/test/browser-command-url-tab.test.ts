// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { describe, expect, it, vi } from "vitest";
import { executeCommand } from "../browser/src/commands.mjs";

describe("browser command url and tab (spec/os/browser/chromium.md)", () => {
  it("refuses a non-web navigation and a non-integer tab id before any effect", async () => {
    const update = vi.fn(async () => ({}));
    const api = {
      tabs: {
        get: vi.fn(async () => ({ id: 7, url: "https://example.com/", status: "complete" })),
        update,
      },
    };
    await expect(executeCommand(api, { subaction: "navigate", id: "7", url: "javascript:alert(1)" }))
      .rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
    await expect(executeCommand(api, { subaction: "navigate", id: "1e3", url: "https://example.com/" }))
      .rejects.toThrow();
    await expect(executeCommand(api, { subaction: "navigate", id: "", url: "https://example.com/" }))
      .rejects.toThrow();
  });
});
