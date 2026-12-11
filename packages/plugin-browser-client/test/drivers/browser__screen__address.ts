// spec/browser/screen/address.md, "Story: Go where I typed"; spec/browser/screen/address.md, "Story: Watch a page load"; spec/browser/screen/address.md, "Story: Browse privately"; spec/browser/screen/address.md, "Story: Find in page"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/browser__screen__address.conformance.ts";
import type { Effect as PageEffect, Event as PageEvent, Page } from "../../gen/browser__screen__address.ts";
import { makeBrowserPageModel, type ScreenMachineModel } from "../../src/screen/machines.vibe";

const pages = new Map<string, ScreenMachineModel<Page, PageEvent, PageEffect>>();

const pageFor = (key: string): ScreenMachineModel<Page, PageEvent, PageEffect> => {
  const existing = pages.get(key);
  if (existing !== undefined) return existing;
  const created = Effect.runSync(makeBrowserPageModel());
  pages.set(key, created);
  return created;
};

export const driver: Driver<Page> = {
  reset: () => {
    pages.clear();
  },
  dispatch: (key, event) =>
    Effect.runSync(pageFor(key).step(event)) === undefined ? "refused" : "accepted",
  receive: (key, raw) =>
    Effect.runSync(pageFor(key).receive(raw)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(pageFor(key).state()),
  observeOutput: (key) => pageFor(key).lastOutput(),
};

export const options: Options<Page> = { keys: ["tab-1", "tab-2"] };
