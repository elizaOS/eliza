// spec/browser/screen/reading.md, "Story: Ask the assistant about the page"; spec/browser/screen/reading.md, "Story: Review an excerpt to ask about"; spec/browser/screen/reading.md, "Story: Hear the page read aloud"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/browser__screen__reading.conformance.ts";
import type { Effect as ReaderEffect, Event as ReaderEvent, Reader } from "../../gen/browser__screen__reading.ts";
import { makeBrowserReaderModel, type ScreenMachineModel } from "../../src/screen/machines.vibe";

const readers = new Map<string, ScreenMachineModel<Reader, ReaderEvent, ReaderEffect>>();

const readerFor = (key: string): ScreenMachineModel<Reader, ReaderEvent, ReaderEffect> => {
  const existing = readers.get(key);
  if (existing !== undefined) return existing;
  const created = Effect.runSync(makeBrowserReaderModel());
  readers.set(key, created);
  return created;
};

export const driver: Driver<Reader> = {
  reset: () => {
    readers.clear();
  },
  dispatch: (key, event) =>
    Effect.runSync(readerFor(key).step(event)) === undefined ? "refused" : "accepted",
  receive: (key, raw) =>
    Effect.runSync(readerFor(key).receive(raw)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(readerFor(key).state()),
  observeOutput: (key) => readerFor(key).lastOutput(),
};

export const options: Options<Reader> = { keys: ["reader-a", "reader-b"] };
