// spec/browser/remoteControl.md, "Story: Run a command on the paired device browser and report only a verified result"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/browser__remoteControl.conformance.ts";
import type { RemoteBrowser } from "../../gen/browser__remoteControl.ts";
import { makePairedRemoteBrowserController, type PairedRemoteBrowserController } from "../../src/remote-control.vibe";

const controllers = new Map<string, PairedRemoteBrowserController>();

const controllerFor = (key: string): PairedRemoteBrowserController => {
  const existing = controllers.get(key);
  if (existing !== undefined) return existing;
  const created = Effect.runSync(makePairedRemoteBrowserController());
  controllers.set(key, created);
  return created;
};

export const driver: Driver<RemoteBrowser> = {
  reset: () => {
    controllers.clear();
  },
  dispatch: (key, event) =>
    Effect.runSync(controllerFor(key).step(event)) === undefined ? "refused" : "accepted",
  receive: (key, raw) =>
    Effect.runSync(controllerFor(key).receive(raw)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(controllerFor(key).state()),
};

export const options: Options<RemoteBrowser> = { keys: ["device-a", "device-b"] };
