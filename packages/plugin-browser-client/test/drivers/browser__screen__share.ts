// spec/browser/screen/share.md, "Story: Share the page"; spec/browser/screen/share.md, "Story: Open the page in another browser"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/browser__screen__share.conformance.ts";
import type { Effect as ShareEffect, Event as ShareEvent, Share } from "../../gen/browser__screen__share.ts";
import { makeBrowserShareModel, type ScreenMachineModel } from "../../src/screen/machines.vibe";

const shares = new Map<string, ScreenMachineModel<Share, ShareEvent, ShareEffect>>();

const shareFor = (key: string): ScreenMachineModel<Share, ShareEvent, ShareEffect> => {
  const existing = shares.get(key);
  if (existing !== undefined) return existing;
  const created = Effect.runSync(makeBrowserShareModel());
  shares.set(key, created);
  return created;
};

export const driver: Driver<Share> = {
  reset: () => {
    shares.clear();
  },
  dispatch: (key, event) =>
    Effect.runSync(shareFor(key).step(event)) === undefined ? "refused" : "accepted",
  receive: (key, raw) =>
    Effect.runSync(shareFor(key).receive(raw)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(shareFor(key).state()),
  observeOutput: (key) => shareFor(key).lastOutput(),
};

export const options: Options<Share> = { keys: ["share-a", "share-b"] };
