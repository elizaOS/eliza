// spec/knowledge/index.md, "Story: Track each document through ingestion, indexing, pinning, sharing, and removal"; spec/knowledge/index.md, "A document begins indexing on ingest, transitions to ready with indexed chunks or failed, and can be pinned, shared, or removed only by its owner"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/knowledge.conformance.ts";
import type { KnowledgeLifecycle } from "../../gen/knowledge.ts";
import { KnowledgeService } from "../../src/index.vibe";

let service = new KnowledgeService();

const runEvent = async (key: string, input: unknown): Promise<"accepted" | "refused"> => {
  try {
    await Effect.runPromise(service.dispatchRawEvent(key, input));
    return "accepted";
  } catch {
    return "refused";
  }
};

export const driver: Driver<KnowledgeLifecycle> = {
  reset: () => {
    service = new KnowledgeService();
  },
  dispatch: (key, event) => runEvent(key, event),
  receive: (key, raw) => runEvent(key, raw),
  observe: async (key) => await service.getLifecycle(key),
};

export const options: Options<KnowledgeLifecycle> = { keys: ["doc-a", "doc-b"] };
