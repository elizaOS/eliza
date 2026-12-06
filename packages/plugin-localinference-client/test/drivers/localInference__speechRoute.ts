// spec/localInference/speechRoute.md, "Story: Hear a reply on the admitted speech route"; spec/localInference/speechRoute.md, "The owner's speech key speaks first, then a usable hosted account, then this device"; spec/localInference/speechRoute.md, "A turn is heard only on the route admitted when it began"; spec/localInference/speechRoute.md, "A network route that fails before audio hands its turn to this device once and holds its key off the network"; spec/localInference/speechRoute.md, "Once audio started, or when the person cancels, the turn ends on its route and holds nothing"; spec/localInference/speechRoute.md, "A hold belongs to the key that failed, lapses at its time, and lifts when the device cannot speak"
import { Clock, Deferred, Effect, Fiber } from "effect";
import type { Driver, Options } from "../../gen/localInference__speechRoute.conformance.ts";
import type { Event, SpeechFailure, SpeechRoute, SpeechRouting } from "../../gen/localInference__speechRoute.ts";
import {
  SpeechAttemptFailed, SpeechRoutingMachine, deviceSpeechUnavailable, speakOnRoute, speechKeyChanged, speechLimitChanged, speechRouting,
} from "../../src/speech-route.vibe";

type StepCommand =
  | { readonly kind: "audio"; readonly route: SpeechRoute; readonly ack: Deferred.Deferred<"accepted" | "refused"> }
  | { readonly kind: "fail"; readonly failure: SpeechFailure }
  | { readonly kind: "finish" };

interface ActiveTurn {
  fiber: Fiber.Fiber<unknown, unknown> | undefined;
  readonly commands: Deferred.Deferred<StepCommand>[];
  nextCommand: Deferred.Deferred<StepCommand>;
  routeReady: Deferred.Deferred<void>;
}

interface Entity {
  readonly machine: SpeechRoutingMachine["Service"];
  nowMs: number;
  readonly clock: Clock.Clock;
  turn: ActiveTurn | undefined;
}

const entities = new Map<string, Entity>();

function makeClock(holder: { nowMs: number }): Clock.Clock {
  return {
    currentTimeMillisUnsafe: () => holder.nowMs,
    currentTimeMillis: Effect.sync(() => holder.nowMs),
    currentTimeNanosUnsafe: () => BigInt(holder.nowMs) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(holder.nowMs) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(holder.nowMs) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(holder.nowMs) * 1_000_000n),
    sleep: () => Effect.void,
  };
}

function entityOf(key: string): Entity {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const machine = Effect.runSync(Effect.gen(function* () {
    return yield* SpeechRoutingMachine;
  }).pipe(Effect.provide(speechRouting())));
  const holder = { nowMs: 0 };
  const clock = makeClock(holder);
  const made: Entity = {
    machine,
    get nowMs() { return holder.nowMs; },
    set nowMs(value) { holder.nowMs = value; },
    clock,
    turn: undefined,
  };
  entities.set(key, made);
  return made;
}

function provideEntity<A, E>(entity: Entity, work: Effect.Effect<A, E, SpeechRoutingMachine>): Effect.Effect<A, E> {
  return work.pipe(
    Effect.provideService(SpeechRoutingMachine, entity.machine),
    Effect.provideService(Clock.Clock, entity.clock),
  );
}

async function dispatchEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = entityOf(key);
  const state = await Effect.runPromise(entity.machine.get());

  switch (event.type) {
    case "keyChanged": {
      const same = JSON.stringify(state.key) === JSON.stringify(event.key);
      if (same) return "refused";
      await Effect.runPromise(provideEntity(entity, speechKeyChanged(event.key)));
      return "accepted";
    }
    case "limitChanged": {
      const same = JSON.stringify(state.limit) === JSON.stringify(event.limit);
      if (same) return "refused";
      await Effect.runPromise(provideEntity(entity, speechLimitChanged(event.limit)));
      return "accepted";
    }
    case "holdLifted": {
      if (state.hold.tag === "NoSpeechHold") return "refused";
      await Effect.runPromise(provideEntity(entity, deviceSpeechUnavailable()));
      return "accepted";
    }
    case "beginTurn": {
      if (state.turn.tag !== "Quiet" || event.nowMs < 0) return "refused";
      entity.nowMs = event.nowMs;
      const active: ActiveTurn = {
        fiber: undefined,
        commands: [],
        nextCommand: Deferred.makeUnsafe<StepCommand>(),
        routeReady: Deferred.makeUnsafe<void>(),
      };
      active.fiber = Effect.runFork(provideEntity(entity, speakOnRoute((route, heard) => Effect.gen(function* () {
        yield* Deferred.succeed(active.routeReady, undefined);
        while (true) {
          const cmd = yield* Deferred.await(active.nextCommand);
          active.nextCommand = Deferred.makeUnsafe<StepCommand>();
          if (cmd.kind === "audio") {
            const current = yield* entity.machine.get();
            const firstOnRoute = cmd.route === route && current.turn.tag === "Speaking" && !current.turn.audible;
            const ok = yield* (firstOnRoute
              ? heard().pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const)))
              : entity.machine.send({ type: "audioStarted", route: cmd.route }).pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))));
            yield* Deferred.succeed(cmd.ack, ok);
          } else if (cmd.kind === "fail") {
            active.routeReady = Deferred.makeUnsafe<void>();
            return yield* Effect.fail(new SpeechAttemptFailed({ failure: cmd.failure, cause: cmd.failure }));
          } else {
            return route;
          }
        }
      }))));
      entity.turn = active;
      await Effect.runPromise(Deferred.await(active.routeReady));
      return "accepted";
    }
    case "audioStarted": {
      if (entity.turn === undefined || state.turn.tag !== "Speaking") return "refused";
      const ack = Deferred.makeUnsafe<"accepted" | "refused">();
      await Effect.runPromise(Deferred.succeed(entity.turn.nextCommand, { kind: "audio", route: event.route, ack }));
      return await Effect.runPromise(Deferred.await(ack));
    }
    case "networkFailed": {
      if (entity.turn === undefined || state.turn.tag !== "Speaking" || state.turn.route === "DeviceRoute" || state.turn.audible || event.nowMs < 0) {
        return "refused";
      }
      entity.nowMs = event.nowMs;
      const active = entity.turn;
      const fallsBack = event.failure.tag !== "NoSpeech" && event.failure.tag !== "CleanupUnconfirmed" && event.failure.tag !== "RequestRefused";
      await Effect.runPromise(Deferred.succeed(active.nextCommand, { kind: "fail", failure: event.failure }));
      if (fallsBack) {
        await Effect.runPromise(Deferred.await(active.routeReady));
      } else {
        if (active.fiber !== undefined) await Effect.runPromise(Fiber.await(active.fiber));
        entity.turn = undefined;
      }
      return "accepted";
    }
    case "speechFinished": {
      if (entity.turn === undefined || state.turn.tag !== "Speaking" || !state.turn.audible) return "refused";
      const active = entity.turn;
      entity.turn = undefined;
      await Effect.runPromise(Deferred.succeed(active.nextCommand, { kind: "finish" }));
      if (active.fiber !== undefined) await Effect.runPromise(Fiber.await(active.fiber));
      return "accepted";
    }
    case "speechFailed": {
      if (entity.turn === undefined || state.turn.tag !== "Speaking" || (!state.turn.audible && state.turn.route !== "DeviceRoute")) {
        return "refused";
      }
      const active = entity.turn;
      entity.turn = undefined;
      await Effect.runPromise(Deferred.succeed(active.nextCommand, { kind: "fail", failure: { tag: "ServerFailed" } }));
      if (active.fiber !== undefined) await Effect.runPromise(Fiber.await(active.fiber));
      return "accepted";
    }
    case "speechCancelled": {
      if (entity.turn === undefined || state.turn.tag !== "Speaking") return "refused";
      const active = entity.turn;
      entity.turn = undefined;
      if (active.fiber !== undefined) await Effect.runPromise(Fiber.interrupt(active.fiber));
      return "accepted";
    }
  }
}

export const driver: Driver<SpeechRouting> = {
  async reset() {
    for (const entity of entities.values()) {
      if (entity.turn?.fiber !== undefined) {
        await Effect.runPromise(Fiber.interrupt(entity.turn.fiber));
      }
    }
    entities.clear();
  },
  dispatch: (key, event) => dispatchEvent(key, event),
  observe: async (key) => Effect.runPromise(entityOf(key).machine.get()),
};

export const options: Options<SpeechRouting> = {
  keys: ["phone-a"],
};
