// spec/localInference/speechOutput.md, "Story: Speak a reply without cutting off what is playing"; spec/localInference/speechOutput.md, "Story: Start streamed speech without needless connections"
import { Deferred, Effect, Fiber } from "effect";
import type { Driver, Options } from "../../gen/localInference__speechOutput.conformance.ts";
import type { Event, Playback, SpeechOutput } from "../../gen/localInference__speechOutput.ts";
import { SpeechOutputMachine, cancelReply, publishReply, speechOutput, type PlaybackSlot } from "../../src/speech-output.vibe";

interface Entity {
  readonly machine: SpeechOutputMachine["Service"];
  playback: Playback;
  publishGate: Deferred.Deferred<string> | undefined;
  publishFiber: Fiber.Fiber<unknown, unknown> | undefined;
}

const entities = new Map<string, Entity>();

function entityOf(key: string): Entity {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const machine = Effect.runSync(Effect.gen(function* () {
    return yield* SpeechOutputMachine;
  }).pipe(Effect.provide(speechOutput())));
  const made: Entity = { machine, playback: "EmptyPlayback", publishGate: undefined, publishFiber: undefined };
  entities.set(key, made);
  return made;
}

async function runAttempt<A, E>(work: Effect.Effect<A, E>): Promise<"accepted" | "refused"> {
  return Effect.runPromise(work.pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))));
}

async function dispatchEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = entityOf(key);
  const { machine } = entity;
  switch (event.type) {
    case "admitSpeech": {
      const before = await Effect.runPromise(machine.get());
      if (before.publication.publishPhase === "PublishAdmitted") return "refused";
      const gate = Deferred.makeUnsafe<string>();
      const slot: PlaybackSlot<string> = {
        current: () => Effect.sync(() => entity.playback),
        play: () => Effect.sync(() => { entity.playback = "PreparedClip"; }),
      };
      entity.publishGate = gate;
      const started = Deferred.makeUnsafe<void>();
      const fiber = Effect.runFork(
        Effect.provideService(
          publishReply(slot, Deferred.succeed(started, undefined).pipe(Effect.flatMap(() => Deferred.await(gate))), { replace: event.replace }),
          SpeechOutputMachine,
          machine,
        ),
      );
      entity.publishFiber = fiber;
      await Effect.runPromise(Deferred.await(started));
      return "accepted";
    }
    case "changePlayback": {
      const outcome = await runAttempt(machine.send(event));
      if (outcome === "accepted") entity.playback = event.kind;
      return outcome;
    }
    case "cancelSpeech": {
      const before = await Effect.runPromise(machine.get());
      if (before.publication.publishPhase !== "PublishAdmitted") return "refused";
      await Effect.runPromise(Effect.provideService(cancelReply(), SpeechOutputMachine, machine));
      return "accepted";
    }
    case "publishSpeech": {
      const before = await Effect.runPromise(machine.get());
      if (before.publication.publishPhase !== "PublishAdmitted" || entity.publishGate === undefined || entity.publishFiber === undefined) {
        return "refused";
      }
      const gate = entity.publishGate;
      const fiber = entity.publishFiber;
      entity.publishGate = undefined;
      entity.publishFiber = undefined;
      await Effect.runPromise(Deferred.succeed(gate, "clip"));
      await Effect.runPromise(Fiber.await(fiber));
      return "accepted";
    }
    case "startBootstrap":
    case "sendBootstrapRequest":
    case "completeBootstrapRequest":
    case "stopBootstrap":
      return runAttempt(machine.send(event));
  }
}

export const driver: Driver<SpeechOutput> = {
  async reset() {
    for (const entity of entities.values()) {
      if (entity.publishFiber !== undefined) {
        await Effect.runPromise(Fiber.interrupt(entity.publishFiber));
      }
    }
    entities.clear();
  },
  dispatch: (key, event) => dispatchEvent(key, event),
  observe: async (key) => Effect.runPromise(entityOf(key).machine.get()),
};

export const options: Options<SpeechOutput> = {
  keys: ["speaker-a"],
};
