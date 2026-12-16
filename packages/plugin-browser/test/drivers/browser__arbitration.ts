// spec/browser/arbitration.md, "Story: Follow the browser the person can see"; spec/browser/arbitration.md, "Story: Keep task binding authority on its original browser"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/browser__arbitration.conformance.ts";
import type { BrowserArbitration } from "../../gen/browser__arbitration.ts";
import { makeBrowserArbitrator, type BrowserArbitrator } from "../../src/arbitration.vibe";

let arbitrator: BrowserArbitrator | undefined;

const active = (): BrowserArbitrator => {
  if (arbitrator !== undefined) return arbitrator;
  arbitrator = Effect.runSync(makeBrowserArbitrator({ nativeHost: true, embeddedConstructor: true, trustValue: "trusted" }));
  return arbitrator;
};

export const driver: Driver<BrowserArbitration> = {
  reset: () => {
    arbitrator = undefined;
  },
  dispatch: (key, event) =>
    Effect.runSync(active().step(key, event)) === undefined ? "refused" : "accepted",
  receive: (key, raw) =>
    Effect.runSync(active().receive(key, raw)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(active().stateFor(key)),
};

export const options: Options<BrowserArbitration> = { keys: ["task-a", "task-b"] };
