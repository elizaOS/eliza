import { describe, expect, it } from "vitest";
import { createEmulatorServer } from "../server.ts";

describe("namespace state that is undefined", () => {
  it("creates an undefined state once instead of on every read", async () => {
    let calls = 0;
    const srv = await createEmulatorServer<undefined>({
      createInitial: () => {
        calls += 1;
        return undefined;
      },
      onRequest: () => {},
    });
    try {
      const afterStart = calls;
      expect(srv.getState()).toBeUndefined();
      expect(srv.getState()).toBeUndefined();
      expect(srv.getState("void")).toBeUndefined();
      expect(srv.getState("void")).toBeUndefined();
      // Only the first read of the new "void" namespace may create state.
      expect(calls).toBe(afterStart + 1);
    } finally {
      await srv.stop();
    }
  });
});
