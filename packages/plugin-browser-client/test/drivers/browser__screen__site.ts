// spec/browser/screen/site.md, "Story: Clear a site's data"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/browser__screen__site.conformance.ts";
import type { Effect as SiteEffect, Event as SiteEvent, Site } from "../../gen/browser__screen__site.ts";
import { makeBrowserSiteModel, type ScreenMachineModel } from "../../src/screen/machines.vibe";

const sites = new Map<string, ScreenMachineModel<Site, SiteEvent, SiteEffect>>();

const siteFor = (key: string): ScreenMachineModel<Site, SiteEvent, SiteEffect> => {
  const existing = sites.get(key);
  if (existing !== undefined) return existing;
  const created = Effect.runSync(makeBrowserSiteModel());
  sites.set(key, created);
  return created;
};

export const driver: Driver<Site> = {
  reset: () => {
    sites.clear();
  },
  dispatch: (key, event) =>
    Effect.runSync(siteFor(key).step(event)) === undefined ? "refused" : "accepted",
  receive: (key, raw) =>
    Effect.runSync(siteFor(key).receive(raw)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(siteFor(key).state()),
  observeOutput: (key) => siteFor(key).lastOutput(),
};

export const options: Options<Site> = { keys: ["site-a", "site-b"] };
