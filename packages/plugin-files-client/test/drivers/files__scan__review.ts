// spec/files/scan/review.md, "Story: Assemble a document and retain a reviewable draft"; spec/files/scan/review.md, "Story: Save only the reviewed scan and see whether the save completed"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/files__scan__review.conformance.ts";
import type { Event, ScanDocument } from "../../gen/files__scan__review.ts";
import { scanReviewModel } from "../../src/documents/scan-document.vibe";

type Model = Effect.Success<ReturnType<typeof scanReviewModel>>;

const models = new Map<string, Model>();
const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work);

async function modelOf(key: string): Promise<Model> {
  const existing = models.get(key);
  if (existing !== undefined) return existing;
  const made = await run(scanReviewModel());
  models.set(key, made);
  return made;
}

export const driver: Driver<ScanDocument> = {
  reset() {
    models.clear();
  },
  dispatch: async (key, event: Event) => (await run((await modelOf(key)).step(event))) === undefined ? "refused" : "accepted",
  receive: async (key, raw) => (await run((await modelOf(key)).receive(raw))) === undefined ? "refused" : "accepted",
  observe: async (key) => await run((await modelOf(key)).state()),
};

export const options: Options<ScanDocument> = {
  keys: ["a", "b"],
};
