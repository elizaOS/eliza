import { Effect, Exit, Fiber } from "effect";
import type { TravelMode } from "@elizaos/plugin-maps-client";
import { until } from "../support/gates.ts";
import { coordinateOf, heldScreen, routeTo, type HeldScreen } from "../support/screen.ts";

export interface NavEntity {
  readonly screen: HeldScreen;
  running?: Fiber.Fiber<unknown, unknown>;
  sessions: number;
}

export function createNavEntities() {
  const entities = new Map<string, NavEntity>();
  return {
    reset() {
      entities.clear();
    },
    entity(key: string): NavEntity {
      const known = entities.get(key);
      if (known !== undefined) return known;
      const made: NavEntity = { screen: heldScreen(), sessions: 0 };
      entities.set(key, made);
      return made;
    },
  };
}

export async function startRerouteOn(
  owner: NavEntity,
  position: NonNullable<NonNullable<HeldScreen["shown"]["guidance"]>["fix"]>,
): Promise<"accepted" | "refused"> {
  const { phone, shown, reroutes } = owner.screen;
  if (shown.guidance === null) return "refused";
  shown.guidance = { ...shown.guidance, fix: position };
  const asked = reroutes.length;
  owner.running = Effect.runFork(Effect.exit(phone.reroute()));
  await until(() => reroutes.length > asked);
  return "accepted";
}

export async function settleRerouteOn(
  owner: NavEntity,
  sameSession: boolean,
  routeNum: number,
  destination: string,
  travel: TravelMode,
): Promise<"accepted" | "refused"> {
  const { shown, reroutes } = owner.screen;
  const active = shown.guidance;
  if (active === null) return "refused";
  if (sameSession && routeNum > 0) shown.guidance = { ...active, routeId: `route-${routeNum}` };
  const route = routeNum > 0 ? routeTo(`route-${routeNum}`, coordinateOf(destination), travel) : undefined;
  await reroutes.at(-1)?.open(Exit.succeed({ session: sameSession ? active.session : active.session + 100, ...(route === undefined ? {} : { route }) }));
  if (owner.running !== undefined) await Effect.runPromise(Fiber.await(owner.running));
  return "accepted";
}
