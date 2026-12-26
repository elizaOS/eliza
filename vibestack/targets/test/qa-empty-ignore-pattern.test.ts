import { describe, expect, it } from "vitest";
import { attachQaProbes } from "../../qa/evidence.ts";

describe("QA evidence ignore patterns", () => {
  it("lets an empty pattern hide no console error or failed request", () => {
    const listeners = new Map<string, (arg: never) => void>();
    const page = {
      on: (event: string, listener: (arg: never) => void) => listeners.set(event, listener),
    };
    const probes = attachQaProbes(page as never, { ignoreConsolePatterns: [""], ignoreUrlPatterns: [""] });
    listeners.get("console")!({ type: () => "error", text: () => "boom" } as never);
    listeners.get("response")!({ url: () => "https://example.test/x", status: () => 500 } as never);
    expect(probes.consoleErrors.map((entry) => entry.text)).toEqual(["boom"]);
    expect(probes.failedRequests.map((entry) => entry.status)).toEqual([500]);

    const hidden = attachQaProbes(page as never, { ignoreConsolePatterns: ["boom"] });
    listeners.get("console")!({ type: () => "error", text: () => "boom" } as never);
    expect(hidden.consoleErrors).toEqual([]);
  });
});
