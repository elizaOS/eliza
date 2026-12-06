// spec/core/retrieval.md, "Story: Maintain the corpus"; spec/core/retrieval.md, "Appending records adds one document and registers each distinct term once"
import type { Driver, Options } from "../../gen/core__retrieval.conformance.ts";
import type { Corpus } from "../../gen/core__retrieval.ts";
import { BM25 } from "../../src/retrieval.vibe";

interface Observed {
  readonly count: number;
  readonly payloads: readonly string[];
  readonly terms: readonly string[];
}

const MAX_UINT32 = 4_294_967_295;
const corpora = new Map<string, BM25>();

function corpusOf(key: string): BM25 {
  const existing = corpora.get(key);
  if (existing !== undefined) return existing;
  const created = new BM25([], { stopWords: new Set<string>(), stemming: false, minLength: 1 });
  corpora.set(key, created);
  return created;
}

export const driver: Driver<Observed> = {
  reset() {
    corpora.clear();
  },
  async dispatch(key, event) {
    const bm25 = corpusOf(key);
    if (event.type === "clearDocuments") {
      bm25.clearDocuments();
      return "accepted";
    }
    if (event.storedLength < 0 || event.storedLength > MAX_UINT32) return "refused";
    const words = event.tokens.filter((token) => token.length > 0);
    await bm25.addDocument({ text: words.join(" "), meta: { payload: event.payload } });
    return "accepted";
  },
  observe(key) {
    const bm25 = corpusOf(key);
    const payloads: string[] = [];
    for (let i = 0; i < bm25.getDocumentCount(); i += 1) {
      const doc = bm25.getDocument(i);
      const meta = doc.meta as { payload?: string } | undefined;
      payloads.push(meta?.payload ?? "");
    }
    return {
      count: bm25.getDocumentCount(),
      payloads,
      terms: [...bm25.termToIndex.keys()],
    };
  },
};

export const options: Options<Observed> = {
  view: (state: Corpus) => ({
    count: state.documents.length,
    payloads: state.documents.map((doc) => doc.payload),
    terms: state.terms.filter((term) => term.length > 0),
  }),
};
