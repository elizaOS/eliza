import { describe, expect, it } from "vitest";
import { createEmulatorControlClient } from "../server.ts";

describe("createEmulatorControlClient origin", () => {
  it("reaches the control plane when the origin carries a path or query", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ ok: true, armed: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const client = createEmulatorControlClient(
      "http://127.0.0.1:9000/base/?token=x",
      undefined,
      fetchImpl,
    );
    await client.reset();
    await client.listFaults();
    expect(urls).toEqual([
      "http://127.0.0.1:9000/__control/reset",
      "http://127.0.0.1:9000/__control/fault",
    ]);
  });
});
