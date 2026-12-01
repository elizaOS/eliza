// spec/maps/requests.md, "Story: Back off when Maps asks me to wait"
import { Clock, Effect, Exit, Fiber } from "effect";
import type { Driver, Options } from "../../gen/maps__requests.conformance.ts";
import type { MapRequests } from "../../gen/maps__requests.ts";
import { cloudMaps, type CloudMaps } from "@elizaos/plugin-maps-client";
import type { MapsProvider } from "@elizaos/plugin-maps-client";
import { cloudFailure, heldCloud, manualClock } from "../support/cloud.ts";
import { until } from "../support/gates.ts";

type View = Omit<MapRequests, "lastReply">;
const view = ({ lastReply: _reply, ...rest }: MapRequests): View => rest;

interface HeldSearch {
  readonly fiber: Fiber.Fiber<unknown, unknown>;
  readonly gate: ReturnType<typeof heldCloud>["searches"][number];
}

interface Phone {
  readonly maps: CloudMaps;
  readonly cloud: ReturnType<typeof heldCloud>;
  readonly clock: ReturnType<typeof manualClock>;
  readonly searches: Map<number, HeldSearch>;
  provider?: MapsProvider;
  account: number;
}

const phones = new Map<string, Phone>();
const on = <A, E>(owner: Phone, work: Effect.Effect<A, E>) => Effect.provideService(work, Clock.Clock, owner.clock.clock);

async function connect(owner: Phone): Promise<void> {
  owner.account += 1;
  await Effect.runPromise(on(owner, owner.maps.bind({ session: `s${owner.account}`, credential: `k${owner.account}`, client: owner.cloud.client })));
  await Effect.runPromise(on(owner, owner.maps.initialize(true)));
}

async function phone(key: string): Promise<Phone> {
  const known = phones.get(key);
  if (known !== undefined) return known;
  const made: Phone = {
    cloud: heldCloud(true),
    clock: manualClock(),
    searches: new Map(),
    account: 0,
    maps: Effect.runSync(cloudMaps((_config, provider) => { made.provider = provider; })),
  };
  phones.set(key, made);
  await connect(made);
  return made;
}

export const driver: Driver<View> = {
  async reset() {
    const searches = [...phones.values()].flatMap((owner) => [...owner.searches.values()]);
    phones.clear();
    await Promise.all(searches.map(async ({ fiber, gate }) => {
      await gate.open(Exit.succeed([]));
      await Effect.runPromise(Fiber.await(fiber));
    }));
  },
  async dispatch(key, event) {
    const owner = await phone(key);
    const before = await Effect.runPromise(on(owner, owner.maps.requests()));
    switch (event.type) {
      case "request": {
        const provider = owner.provider;
        if (provider === undefined) throw new Error("The connected phone has no Maps provider");
        const index = owner.cloud.searches.length;
        const fiber = Effect.runFork(on(owner, provider.search("pharmacy")));
        if (!(await until(() => owner.cloud.searches.length > index || fiber.pollUnsafe() !== undefined))) {
          await Effect.runPromise(Fiber.interrupt(fiber));
          throw new Error("The Maps request neither reached the provider nor answered");
        }
        const gate = owner.cloud.searches[index];
        if (gate === undefined) {
          const failed = Exit.findErrorOption(await Effect.runPromise(Fiber.await(fiber)));
          if (before.now < before.until && failed._tag === "Some" && failed.value.code === "rate-limited") return "refused";
          throw new Error("Maps refused a request without the expected active pause");
        }
        const sent = await Effect.runPromise(on(owner, owner.maps.requests()));
        if (before.now < before.until || sent.pending <= before.calls || owner.searches.has(sent.pending)) {
          await gate.open(Exit.succeed([]));
          await Effect.runPromise(Fiber.await(fiber));
          throw new Error("Maps dispatched during a pause or reused a request token");
        }
        owner.searches.set(sent.pending, { fiber, gate });
        return "accepted";
      }
      case "tick": {
        owner.clock.time.now += 1;
        return "accepted";
      }
      case "refusal": {
        if (event.retryAfter <= 0) return "refused";
        const held = owner.searches.get(event.token);
        if (held === undefined) return "accepted";
        owner.searches.delete(event.token);
        await held.gate.open(Exit.fail(cloudFailure({ tag: "CloudRateLimited", retryAt: owner.clock.time.now + event.retryAfter })));
        await Effect.runPromise(Fiber.await(held.fiber));
        return "accepted";
      }
      case "settleRequest": {
        if (event.token <= 0 || before.pending !== event.token) return "refused";
        const held = owner.searches.get(event.token);
        if (held === undefined) throw new Error("The pending Maps request has no provider call");
        owner.searches.delete(event.token);
        await held.gate.open(Exit.succeed([]));
        await Effect.runPromise(Fiber.await(held.fiber));
        return "accepted";
      }
      case "reopen": {
        await Effect.runPromise(on(owner, owner.maps.reopen()));
        return "accepted";
      }
      case "retireSession": {
        await connect(owner);
        return "accepted";
      }
      default: {
        const unreachable: never = event;
        return unreachable;
      }
    }
  },
  observe: async (key) => {
    const owner = await phone(key);
    return view(await Effect.runPromise(on(owner, owner.maps.requests())));
  },
};

export const options: Options<View> = { view, keys: ["phone"] };
