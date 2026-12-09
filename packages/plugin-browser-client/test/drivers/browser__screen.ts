// spec/browser/screen/index.md, "Story: Open, pick and close tabs"; spec/browser/screen/index.md, "Story: Keep my tabs through a restart"; spec/browser/screen/index.md, "Story: Save the session"; spec/browser/screen/index.md, "Story: Clear all browsing data"; spec/browser/screen/index.md, "Story: Let the agent open a page"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/browser__screen.conformance.ts";
import type { Browser, Effect as TabsEffect, Event as TabsEvent } from "../../gen/browser__screen.ts";
import { makeBrowserTabsModel, type ScreenMachineModel } from "../../src/screen/machines.vibe";

const screens = new Map<string, ScreenMachineModel<Browser, TabsEvent, TabsEffect>>();

const screenFor = (key: string): ScreenMachineModel<Browser, TabsEvent, TabsEffect> => {
  const existing = screens.get(key);
  if (existing !== undefined) return existing;
  const created = Effect.runSync(makeBrowserTabsModel());
  screens.set(key, created);
  return created;
};

export const driver: Driver<Browser> = {
  reset: () => {
    screens.clear();
  },
  dispatch: (key, event) =>
    Effect.runSync(screenFor(key).step(event)) === undefined ? "refused" : "accepted",
  receive: (key, raw) =>
    Effect.runSync(screenFor(key).receive(raw)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(screenFor(key).state()),
  observeOutput: (key) => screenFor(key).lastOutput(),
};

export const options: Options<Browser> = { keys: ["screen-a", "screen-b"] };
