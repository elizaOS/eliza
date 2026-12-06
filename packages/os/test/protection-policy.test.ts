// spec/os/browser/protection.md, "Story: Block known-bad sites without blocking unknown ones"
import { describe, expect, it } from "vitest";
import {
  downloadThreatFeed,
  PHISHING_COMMIT_FEED,
  PHISHING_FEED,
  readFeedBody,
  REPUTATION_FEEDS,
} from "../browser/protection/policy.mjs";

const sha = "a".repeat(40);
const atomFeed = `<feed><entry><id>tag:github.com,2008:Grit::Commit/${sha}</id><updated>2026-11-30T12:00:00Z</updated></entry></feed>`;
const mirrorUrl = `https://raw.githubusercontent.com/Phishing-Database/Phishing.Database/${sha}/phishing-domains-ACTIVE.txt`;
const phishingFeed = REPUTATION_FEEDS[0];

const urlOf = (input: Parameters<typeof fetch>[0]): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

describe('threat feed download and body reading (spec/os/browser/protection.md, "Story: Block known-bad sites without blocking unknown ones")', () => {
  it("rejects responses with a null body as Feed unavailable instead of throwing TypeError", async () => {
    const empty = new Response(null, { status: 204 });
    await expect(readFeedBody(empty)).rejects.toThrow("Feed unavailable");
  });

  it("validates mirror fallback payloads with parseThreatDomains instead of returning malformed lists", async () => {
    const fetchImpl = ((input: Parameters<typeof fetch>[0]) => {
      const target = urlOf(input);
      if (target === PHISHING_FEED) return Promise.resolve(new Response("unavailable", { status: 503 }));
      if (target === PHISHING_COMMIT_FEED) return Promise.resolve(new Response(atomFeed, { status: 200 }));
      if (target === mirrorUrl) return Promise.resolve(new Response("only-one.example.test\nnot valid host\n", { status: 200 }));
      return Promise.resolve(new Response("not found", { status: 404 }));
    }) as typeof fetch;

    await expect(
      downloadThreatFeed(phishingFeed, { fetchImpl, now: () => 1700000000000, minEntries: 10 }),
    ).rejects.toThrow("Invalid threat feed");
  });

  it("returns admitted domains for the primary feed source", async () => {
    const validList = Array.from({ length: 12 }, (_, index) => `primary-${index}.example.test`).join("\n");
    const fetchImpl = ((input: Parameters<typeof fetch>[0]) => {
      if (urlOf(input) === PHISHING_FEED) return Promise.resolve(new Response(validList, { status: 200 }));
      return Promise.resolve(new Response("not found", { status: 404 }));
    }) as typeof fetch;

    const downloaded = await downloadThreatFeed(phishingFeed, {
      fetchImpl,
      now: () => 1700000000000,
      minEntries: 10,
    });
    expect(downloaded.body).toBe(validList);
    expect(downloaded.domains).toBeInstanceOf(Set);
    expect(downloaded.domains.size).toBe(12);
    expect(downloaded.domains.has("primary-0.example.test")).toBe(true);
    expect(downloaded.downloadedAt).toBe(1700000000000);
  });

  it("accepts a well-formed mirror fallback list meeting minEntries and returns admitted domains", async () => {
    const validList = Array.from({ length: 12 }, (_, index) => `phish-${index}.example.test`).join("\n");
    const fetchImpl = ((input: Parameters<typeof fetch>[0]) => {
      const target = urlOf(input);
      if (target === PHISHING_FEED) return Promise.resolve(new Response("unavailable", { status: 503 }));
      if (target === PHISHING_COMMIT_FEED) return Promise.resolve(new Response(atomFeed, { status: 200 }));
      if (target === mirrorUrl) return Promise.resolve(new Response(validList, { status: 200 }));
      return Promise.resolve(new Response("not found", { status: 404 }));
    }) as typeof fetch;

    const downloaded = await downloadThreatFeed(phishingFeed, {
      fetchImpl,
      now: () => 1700000000000,
      minEntries: 10,
    });
    expect(downloaded.body).toBe(validList);
    expect(downloaded.domains).toBeInstanceOf(Set);
    expect(downloaded.domains.size).toBe(12);
    expect(downloaded.domains.has("phish-0.example.test")).toBe(true);
    expect(downloaded.downloadedAt).toBe(1700000000000);
  });
});
