// spec/browser/screen/library.md, "Story: Keep bookmarks"; spec/browser/screen/library.md, "Story: Look back through history"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/browser__screen__library.conformance.ts";
import type { Effect as LibraryEffect, Event as LibraryEvent, Library } from "../../gen/browser__screen__library.ts";
import { makeBrowserLibraryModel, type ScreenMachineModel } from "../../src/screen/machines.vibe";

const libraries = new Map<string, ScreenMachineModel<Library, LibraryEvent, LibraryEffect>>();

const libraryFor = (key: string): ScreenMachineModel<Library, LibraryEvent, LibraryEffect> => {
  const existing = libraries.get(key);
  if (existing !== undefined) return existing;
  const created = Effect.runSync(makeBrowserLibraryModel());
  libraries.set(key, created);
  return created;
};

export const driver: Driver<Library> = {
  reset: () => {
    libraries.clear();
  },
  dispatch: (key, event) =>
    Effect.runSync(libraryFor(key).step(event)) === undefined ? "refused" : "accepted",
  receive: (key, raw) =>
    Effect.runSync(libraryFor(key).receive(raw)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(libraryFor(key).state()),
  observeOutput: (key) => libraryFor(key).lastOutput(),
};

export const options: Options<Library> = { keys: ["library-a", "library-b"] };
