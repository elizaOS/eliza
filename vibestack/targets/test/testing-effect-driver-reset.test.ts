import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { effectDriver } from "../../testing/conformance.ts";

describe("effect driver reset", () => {
  it("rebuilds after a release fails, so the next trace still runs", async () => {
    let built = 0;
    let releases = 0;
    const layer = Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.sync(() => {
          built++;
        }),
        () =>
          Effect.sync(() => {
            releases++;
            if (releases === 1) throw new Error("release failed");
          }),
      ),
    );
    const driver = effectDriver(layer, {
      dispatch: (_key: string, event: string) => Effect.succeed(event),
      observe: () => Effect.succeed("seen"),
    } as never);
    await driver.dispatch("app", "first" as never);
    expect(built).toBe(1);
    await expect(driver.reset()).rejects.toThrow("release failed");
    await expect(driver.dispatch("app", "second" as never)).resolves.toBe("second");
    expect(built).toBe(2);
    await driver[Symbol.asyncDispose]();
    expect(releases).toBe(2);
  });
});
