import { describe, expect, it } from "vitest";
import { BM25 } from "../src/retrieval.vibe";

describe("BM25 fieldBoosts prototype safety and own-key indexing", () => {
  it("does not poison averageDocLength or search scores when a document has Object.prototype field names", () => {
    const bm25 = new BM25([
      { toString: "quarterly report", body: "budget forecast" },
      { body: "unrelated note" },
    ]);

    const termHits = bm25.search("budget");
    expect(termHits.length).toBe(1);
    expect(termHits[0]?.index).toBe(0);
    expect(Number.isFinite(termHits[0]?.score)).toBe(true);
    expect((termHits[0]?.score ?? 0) > 0).toBe(true);

    const phraseHits = bm25.searchPhrase("quarterly report");
    expect(phraseHits.length).toBe(1);
    expect(phraseHits[0]?.index).toBe(0);
    expect(Number.isFinite(phraseHits[0]?.score)).toBe(true);
    expect((phraseHits[0]?.score ?? 0) > 0).toBe(true);
  });

  it("ignores inherited prototype string properties on documents and preserves zero-boost fallback to 1", () => {
    const proto = { secret: "inherited zebra token" };
    const doc = Object.assign(Object.create(proto) as Record<string, unknown>, { body: "visible alpha" });
    const bm25 = new BM25([doc], { fieldBoosts: { body: 0 } });

    expect(bm25.search("zebra")).toEqual([]);
    const hits = bm25.search("alpha");
    expect(hits.length).toBe(1);
    expect(hits[0]?.index).toBe(0);
    expect((hits[0]?.score ?? 0) > 0).toBe(true);
  });
});
