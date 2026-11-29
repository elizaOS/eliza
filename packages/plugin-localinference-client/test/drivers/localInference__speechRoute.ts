// spec/localInference/speechRoute.md, "Story: Hear a reply on the admitted speech route"
import { Deferred, Effect, Fiber, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import type { Driver, Options } from "../../gen/localInference__speechRoute.conformance.ts";
import type { Event, SpeechFailure, SpeechRoute, SpeechRouting } from "../../gen/localInference__speechRoute.ts";
import { makeKeyedDriver, raceEntered } from "../driver-utils.ts";
import {
  SpeechAttemptFailed,
  SpeechRoutingMachine,
  deviceSpeechUnavailable,
  nextSpeechRoute,
  speakOnRoute,
  speechKeyChanged,
  speechLimitChanged,
  speechRouting,
} from "../../src/index.vibe";

type AttemptCommand =
  | { readonly tag: "finish" }
  | { readonly tag: "fail"; readonly failure: SpeechFailure };

interface ActiveAttempt {
  readonly route: SpeechRoute;
  readonly heard: () => Effect.Effect<void, unknown>;
  readonly command: Deferred.Deferred<AttemptCommand>;
}

class RouteHarness {
  readonly runtime = ManagedRuntime.make(Layer.mergeAll(speechRouting(), TestClock.layer()));
  clockMs = 0;
  turnFiber: Fiber.Fiber<string, unknown> | null = null;
  activeAttempt: ActiveAttempt | null = null;
  nextAttemptGate: Deferred.Deferred<ActiveAttempt> | null = null;

  private async advanceClock(nowMs: number): Promise<void> {
    if (nowMs > this.clockMs) {
      this.clockMs = nowMs;
      await this.runtime.runPromise(TestClock.setTime(nowMs));
    }
  }

  async dispatch(event: Event): Promise<"accepted" | "refused"> {
    const before = await this.observe();

    if (event.type === "keyChanged") {
      await this.runtime.runPromise(speechKeyChanged(event.key));
      const after = await this.observe();
      return JSON.stringify(before.key) === JSON.stringify(after.key) ? "refused" : "accepted";
    }

    if (event.type === "limitChanged") {
      await this.runtime.runPromise(speechLimitChanged(event.limit));
      const after = await this.observe();
      return JSON.stringify(before.limit) === JSON.stringify(after.limit) ? "refused" : "accepted";
    }

    if (event.type === "holdLifted") {
      await this.runtime.runPromise(deviceSpeechUnavailable());
      const after = await this.observe();
      return before.hold.tag !== "NoSpeechHold" && after.hold.tag === "NoSpeechHold" ? "accepted" : "refused";
    }

    if (event.type === "beginTurn") {
      if (event.nowMs < 0) return "refused";
      if (before.turn.tag === "Quiet") {
        await this.advanceClock(event.nowMs);
        await this.runtime.runPromise(nextSpeechRoute());
      }
      const entered = await this.runtime.runPromise(Deferred.make<ActiveAttempt>());
      this.nextAttemptGate = entered;
      const registerSlot = (slot: ActiveAttempt) => {
        this.activeAttempt = slot;
        const gate = this.nextAttemptGate;
        this.nextAttemptGate = null;
        return gate;
      };
      const fiber = this.runtime.runFork(
        speakOnRoute((route, heard) =>
          Effect.gen(function* () {
            const command = yield* Deferred.make<AttemptCommand>();
            const slot: ActiveAttempt = { route, heard, command };
            const gate = registerSlot(slot);
            if (gate !== null) {
              yield* Deferred.succeed(gate, slot);
            }
            const next = yield* Deferred.await(command);
            if (next.tag === "fail") {
              return yield* Effect.fail(new SpeechAttemptFailed({ failure: next.failure, cause: null }));
            }
            return "spoken";
          }),
        ),
      );
      const outcome = await raceEntered(this.runtime, entered, fiber);
      if (outcome === "refused") {
        this.nextAttemptGate = null;
        return "refused";
      }
      this.turnFiber = fiber;
      return "accepted";
    }

    if (event.type === "audioStarted") {
      if (before.turn.tag !== "Speaking" || before.turn.audible) return "refused";
      if (before.turn.route !== event.route) {
        return this.runtime.runPromise(
          Effect.match(
            Effect.gen(function* () {
              const machine = yield* SpeechRoutingMachine;
              yield* machine.send({ type: "audioStarted", route: event.route });
            }),
            { onFailure: () => "refused" as const, onSuccess: () => "accepted" as const },
          ),
        );
      }
      const current = this.activeAttempt;
      if (current === null) return "refused";
      return this.runtime.runPromise(
        Effect.match(current.heard(), {
          onFailure: () => "refused" as const,
          onSuccess: () => "accepted" as const,
        }),
      );
    }

    if (event.type === "networkFailed") {
      if (
        before.turn.tag !== "Speaking" ||
        before.turn.route === "DeviceRoute" ||
        before.turn.audible ||
        event.nowMs < 0
      ) {
        return "refused";
      }
      const current = this.activeAttempt;
      const fiber = this.turnFiber;
      if (current === null || fiber === null) return "refused";
      await this.advanceClock(event.nowMs);
      const fallbackEntered = await this.runtime.runPromise(Deferred.make<ActiveAttempt>());
      this.nextAttemptGate = fallbackEntered;
      await this.runtime.runPromise(
        Deferred.succeed(current.command, { tag: "fail", failure: event.failure }),
      );
      const outcome = await this.runtime.runPromise(
        Effect.race(
          Effect.map(Deferred.await(fallbackEntered), () => "fallback" as const),
          Effect.map(Fiber.await(fiber), () => "ended" as const),
        ),
      );
      if (outcome === "ended") {
        this.nextAttemptGate = null;
        this.activeAttempt = null;
        this.turnFiber = null;
      }
      return "accepted";
    }

    if (event.type === "speechFinished") {
      if (before.turn.tag !== "Speaking" || !before.turn.audible) return "refused";
      return this.settleCurrentAttempt({ tag: "finish" });
    }

    if (event.type === "speechFailed") {
      if (
        before.turn.tag !== "Speaking" ||
        (!before.turn.audible && before.turn.route !== "DeviceRoute")
      ) {
        return "refused";
      }
      return this.settleCurrentAttempt({ tag: "fail", failure: { tag: "Offline" } });
    }

    if (before.turn.tag !== "Speaking" || this.turnFiber === null) return "refused";
    const fiber = this.turnFiber;
    this.activeAttempt = null;
    this.turnFiber = null;
    await this.runtime.runPromise(Fiber.interrupt(fiber));
    return "accepted";
  }

  private async settleCurrentAttempt(command: AttemptCommand): Promise<"accepted" | "refused"> {
    const current = this.activeAttempt;
    const fiber = this.turnFiber;
    if (current === null || fiber === null) return "refused";
    this.activeAttempt = null;
    this.turnFiber = null;
    await this.runtime.runPromise(Deferred.succeed(current.command, command));
    await this.runtime.runPromise(Effect.ignore(Fiber.join(fiber)));
    return "accepted";
  }

  async observe(): Promise<SpeechRouting> {
    return this.runtime.runPromise(
      Effect.gen(function* () {
        const machine = yield* SpeechRoutingMachine;
        return yield* machine.get();
      }),
    );
  }

  async dispose(): Promise<void> {
    if (this.turnFiber !== null) {
      await this.runtime.runPromise(Fiber.interrupt(this.turnFiber));
      this.turnFiber = null;
    }
    await this.runtime.dispose();
  }
}

export const driver: Driver & AsyncDisposable = makeKeyedDriver(() => new RouteHarness());

export const options: Options = { keys: ["a", "b"], steps: 25 };
