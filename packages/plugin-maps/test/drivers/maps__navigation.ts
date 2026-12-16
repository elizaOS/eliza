// spec/maps/navigation.md, "Story: Plan directions and keep me in control of guidance"
import { Effect, Exit, Fiber } from "effect";
import type { Driver, Options } from "../../gen/maps__navigation.conformance.ts";
import type { Directions, Travel } from "../../gen/maps__navigation.ts";
import type { TravelMode } from "@elizaos/plugin-maps-client";
import { usableNavigationFix } from "@elizaos/plugin-maps-client";
import { until } from "../support/gates.ts";
import { coordinateOf, positionOf, routeTo } from "../support/screen.ts";
import { createNavEntities, settleRerouteOn, startRerouteOn } from "./_maps-nav-harness.ts";

type View = Omit<Directions, "owner" | "route"> & { readonly owned: boolean; readonly routed: boolean };
const view = ({ owner, route, ...rest }: Directions): View => ({ ...rest, owned: owner > 0, routed: route > 0 });
const modes: Record<Travel, TravelMode> = { Drive: "drive", Walk: "walk", Bicycle: "bicycle", Transit: "transit" };

const store = createNavEntities();

export const driver: Driver<View> = {
  reset: () => store.reset(),
  async dispatch(key, event) {
    const owner = store.entity(key);
    const { phone, shown, grants, fixes, plans } = owner.screen;
    const s = await Effect.runPromise(phone.directions());
    const current = (ticket: number) => ticket === s.ticket && s.selection === s.capturedSelection;
    switch (event.type) {
      case "startPlan": {
        const plan = event.plan;
        if (s.active || plan.ownerId <= 0 || plan.destination === "" || !plan.providerReady || !plan.modeSupported || !plan.validReference) return "refused";
        const asked = grants.length;
        const destination = { provider: "eliza-cloud", providerPlaceId: plan.destination, name: plan.destination, coordinates: coordinateOf(plan.destination) };
        owner.running = Effect.runFork(Effect.exit(phone.start({ destination, travelMode: modes[plan.travel] })));
        await until(() => grants.length > asked);
        return "accepted";
      }
      case "selectionChanges": {
        if (s.owner <= 0 || s.active) return "refused";
        await Effect.runPromise(phone.sheetChanged());
        return "accepted";
      }
      case "receiveFix": {
        const position = positionOf(event.fix.age, event.fix.accuracy, event.fix.precise);
        if (s.phase !== "AwaitingFix" || !current(event.ticket) || !event.alreadyGranted || !event.fix.present || !usableNavigationFix(position, Date.now())) return "refused";
        const asked = plans.length;
        const located = fixes.length;
        await grants.at(-1)?.open(Exit.succeed(true));
        await until(() => fixes.length > located);
        await fixes.at(-1)?.open(Exit.succeed(position));
        await until(() => plans.length > asked);
        return "accepted";
      }
      case "planSettles": {
        if (s.phase !== "Planning" || !current(event.ticket)) return "refused";
        const exact = event.result.route > 0 && event.result.destination === s.destination && event.result.travel === s.travel;
        const travel = modes[event.result.travel];
        await plans.at(-1)?.open(Exit.succeed(exact ? routeTo("planned", coordinateOf(s.destination), travel) : routeTo("elsewhere", { latitude: 0, longitude: 0 }, travel)));
        if (owner.running !== undefined) await Effect.runPromise(Fiber.await(owner.running));
        return "accepted";
      }
      case "confirmGuidance": {
        if (s.phase !== "Confirm" || s.route <= 0) return "refused";
        await Effect.runPromise(phone.confirmed());
        owner.sessions += 1;
        shown.guidance = { session: owner.sessions, routeId: "planned", placeName: s.destination, travelMode: modes[s.travel], rerouting: false, arrived: false };
        await Effect.runPromise(phone.guidanceStarted(shown.guidance));
        return "accepted";
      }
      case "startReroute": {
        const position = positionOf(event.fix.age, event.fix.accuracy, event.fix.precise);
        if (s.phase !== "Guiding" || !event.fix.present || !usableNavigationFix(position, Date.now())) return "refused";
        return startRerouteOn(owner, position);
      }
      case "rerouteSettles": {
        if (s.phase !== "Rerouting" || event.ticket !== s.ticket) return "refused";
        return settleRerouteOn(owner, event.sameSession, event.route, s.destination, modes[s.travel]);
      }
      case "stop": {
        if (s.phase === "Idle") return "refused";
        await Effect.runPromise(Effect.exit(phone.stop()));
        await Effect.runPromise(phone.guidanceEnded());
        return "accepted";
      }
      case "retire": {
        if (s.owner <= 0) return "refused";
        await Effect.runPromise(phone.retire());
        shown.guidance = null;
        await Effect.runPromise(phone.guidanceEnded());
        return "accepted";
      }
      default: {
        const unreachable: never = event;
        return unreachable;
      }
    }
  },
  observe: async (key) => view(await Effect.runPromise(store.entity(key).screen.phone.directions())),
};

export const options: Options<View> = { view, keys: ["phone"] };
