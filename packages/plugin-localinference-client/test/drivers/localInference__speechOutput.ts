// spec/localInference/speechOutput.md, "Story: Speak a reply without cutting off what is playing"; spec/localInference/speechOutput.md, "Story: Start streamed speech without needless connections"
import { Deferred, Effect, Exit, Fiber, ManagedRuntime } from "effect";
import type { Driver, Options } from "../../gen/localInference__speechOutput.conformance.ts";
import type { Event, Playback, SpeechOutput } from "../../gen/localInference__speechOutput.ts";
import { makeKeyedDriver, raceEntered } from "../driver-utils.ts";
import {
  SpeechOutputMachine,
  cancelReply,
  publishReply,
  sendSpeechBootstrapStep,
  speechOutput,
  startSpeechBootstrap,
  stopSpeechBootstrap,
  type BootstrapRequest,
  type Connection,
  type PlaybackSlot,
  type Publication,
} from "../../src/index.vibe";

interface BootstrapNotice {
  readonly request: BootstrapRequest;
  readonly connection: Connection;
}

class OutputHarness {
  readonly runtime = ManagedRuntime.make(speechOutput());
  slotPlayback: Playback = "EmptyPlayback";
  playedCount = 0;
  pendingPrepare: Deferred.Deferred<string> | null = null;
  pendingPublish: Fiber.Fiber<Publication, never> | null = null;
  bootstrapStepFiber: Fiber.Fiber<SpeechOutput, unknown> | null = null;
  completeGate: Deferred.Deferred<void> | null = null;

  private readonly slot: PlaybackSlot<string> = {
    current: () => Effect.sync(() => this.slotPlayback),
    play: () =>
      Effect.sync(() => {
        this.slotPlayback = "PreparedClip";
        this.playedCount += 1;
      }),
  };

  async dispatch(event: Event): Promise<"accepted" | "refused"> {
    if (event.type === "admitSpeech") {
      if (this.pendingPublish !== null) {
        const res = await this.runtime.runPromise(
          publishReply(this.slot, Effect.succeed("busy"), { replace: event.replace }),
        );
        return res === "busy" ? "refused" : "accepted";
      }
      const admittedGate = await this.runtime.runPromise(Deferred.make<void>());
      const prepareGate = await this.runtime.runPromise(Deferred.make<string>());
      this.pendingPrepare = prepareGate;
      const program = publishReply(
        this.slot,
        Effect.gen(function* () {
          yield* Deferred.succeed(admittedGate, undefined);
          return yield* Deferred.await(prepareGate);
        }),
        { replace: event.replace },
      );
      this.pendingPublish = this.runtime.runFork(program);
      await this.runtime.runPromise(Deferred.await(admittedGate));
      return "accepted";
    }

    if (event.type === "changePlayback") {
      const outcome = await this.runtime.runPromise(
        Effect.match(
          Effect.gen(function* () {
            const machine = yield* SpeechOutputMachine;
            yield* machine.send({ type: "changePlayback", kind: event.kind });
          }),
          { onFailure: () => "refused" as const, onSuccess: () => "accepted" as const },
        ),
      );
      if (outcome === "accepted") this.slotPlayback = event.kind;
      return outcome;
    }

    if (event.type === "cancelSpeech") {
      const before = await this.observe();
      await this.runtime.runPromise(cancelReply());
      const after = await this.observe();
      return before.publication.cancelRequested !== after.publication.cancelRequested || before.publication.publishPhase === "PublishAdmitted"
        ? (before.publication.publishPhase === "PublishAdmitted" ? "accepted" : "refused")
        : "refused";
    }

    if (event.type === "publishSpeech") {
      if (this.pendingPrepare === null || this.pendingPublish === null) return "refused";
      const prepare = this.pendingPrepare;
      const fiber = this.pendingPublish;
      this.pendingPrepare = null;
      this.pendingPublish = null;
      await this.runtime.runPromise(Deferred.succeed(prepare, "clip"));
      await this.runtime.runPromise(Fiber.join(fiber));
      return "accepted";
    }

    if (event.type === "startBootstrap") {
      return this.runtime.runPromise(
        Effect.match(startSpeechBootstrap({ http1: event.http1, keepAlive: event.keepAlive }), {
          onFailure: () => "refused" as const,
          onSuccess: () => "accepted" as const,
        }),
      );
    }

    if (event.type === "sendBootstrapRequest") {
      const entered = await this.runtime.runPromise(Deferred.make<BootstrapNotice>());
      const gate = await this.runtime.runPromise(Deferred.make<void>());
      const fiber = this.runtime.runFork(
        sendSpeechBootstrapStep((request, connection) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, { request, connection });
            yield* Deferred.await(gate);
          }),
        ),
      );
      const outcome = await raceEntered(this.runtime, entered, fiber);
      if (outcome === "refused") return "refused";
      this.bootstrapStepFiber = fiber;
      this.completeGate = gate;
      return "accepted";
    }

    if (event.type === "completeBootstrapRequest") {
      if (this.completeGate === null || this.bootstrapStepFiber === null) return "refused";
      const gate = this.completeGate;
      const fiber = this.bootstrapStepFiber;
      this.completeGate = null;
      this.bootstrapStepFiber = null;
      await this.runtime.runPromise(Deferred.succeed(gate, undefined));
      const exit = await this.runtime.runPromise(Fiber.await(fiber));
      return Exit.isSuccess(exit) ? "accepted" : "refused";
    }

    if (this.bootstrapStepFiber !== null) {
      const fiber = this.bootstrapStepFiber;
      this.bootstrapStepFiber = null;
      this.completeGate = null;
      await this.runtime.runPromise(Fiber.interrupt(fiber));
    }
    return this.runtime.runPromise(
      Effect.match(stopSpeechBootstrap(), {
        onFailure: () => "refused" as const,
        onSuccess: () => "accepted" as const,
      }),
    );
  }

  async observe(): Promise<SpeechOutput> {
    return this.runtime.runPromise(
      Effect.gen(function* () {
        const machine = yield* SpeechOutputMachine;
        return yield* machine.get();
      }),
    );
  }

  async dispose(): Promise<void> {
    if (this.pendingPublish !== null) {
      await this.runtime.runPromise(Fiber.interrupt(this.pendingPublish));
      this.pendingPublish = null;
    }
    if (this.bootstrapStepFiber !== null) {
      await this.runtime.runPromise(Fiber.interrupt(this.bootstrapStepFiber));
      this.bootstrapStepFiber = null;
    }
    await this.runtime.dispose();
  }
}

export const driver: Driver & AsyncDisposable = makeKeyedDriver(() => new OutputHarness());

export const options: Options = { keys: ["a", "b"], steps: 25 };
