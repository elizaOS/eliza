import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { TurnControllerRegistry, type TurnEvent } from "../src/runtime/turn-controller.vibe";

it.live("TurnControllerRegistry.emit avoids infinite loops on delete-and-readd listeners and isolates async rejections", () =>
  Effect.promise(async () => {
    const registry = new TurnControllerRegistry();
    let calls = 0;
    let unsub: (() => void) | undefined;
    const selfReadding = (_event: TurnEvent) => {
      calls += 1;
      if (calls > 5) {
        throw new Error("infinite loop detected");
      }
      unsub?.();
      unsub = registry.onEvent(selfReadding);
    };
    unsub = registry.onEvent(selfReadding);

    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      registry.onEvent(async () => {
        throw new Error("async listener boom");
      });

      const out = await registry.runWith("room-1", async () => "ok");
      assert.strictEqual(out, "ok");
      // One call for "started", one call for "completed" (never revisited within the same emit).
      assert.strictEqual(calls, 2);
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(unhandled, null);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }));
