// spec/maps/sessionReroute.md, "Story: Reroute the navigation I started, whoever planned the route"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/maps__sessionReroute.conformance.ts";
import type { GuidedSession } from "../../gen/maps__sessionReroute.ts";
import { usableNavigationFix } from "@elizaos/plugin-maps-client";
import { positionOf } from "../support/screen.ts";
import { createNavEntities, settleRerouteOn, startRerouteOn } from "./_maps-nav-harness.ts";

type View = Omit<GuidedSession, "route"> & { readonly routed: boolean };
const view = ({ route, ...rest }: GuidedSession): View => ({ ...rest, routed: route > 0 });

const store = createNavEntities();

export const driver: Driver<View> = {
  reset: () => store.reset(),
  async dispatch(key, event) {
    const owner = store.entity(key);
    const { phone, shown } = owner.screen;
    const s = await Effect.runPromise(phone.session());
    switch (event.type) {
      case "ownerStarts": {
        if (s.phase !== "NoSession" || event.session <= s.session || event.route <= 0) return "refused";
        shown.guidance = { session: event.session, routeId: `route-${event.route}`, placeName: "Ferry Building", travelMode: "drive", rerouting: false, arrived: false };
        await Effect.runPromise(phone.guidanceStarted(shown.guidance));
        return "accepted";
      }
      case "startSessionReroute": {
        const position = positionOf(event.fix.age, event.fix.accuracy, event.fix.precise);
        if (s.phase !== "SessionGuiding" || !event.fix.present || !usableNavigationFix(position, Date.now())) return "refused";
        return startRerouteOn(owner, position);
      }
      case "sessionRerouteSettles": {
        if (s.phase !== "SessionRerouting" || event.ticket !== s.ticket) return "refused";
        return settleRerouteOn(owner, event.sameSession, event.route, "Ferry Building", "drive");
      }
      case "sessionEnds": {
        if (s.phase === "NoSession") return "refused";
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
  observe: async (key) => view(await Effect.runPromise(store.entity(key).screen.phone.session())),
};

export const options: Options<View> = { view, keys: ["phone"] };
