// spec/os/browser/protection.md, "Story: Block known-bad sites without blocking unknown ones"; spec/os/browser/protection.md, "### A failed refresh keeps the loaded list, and no refresh of a list starts within a minute of its last one ending"
/** Tests that the warning page names the publication date of a protection list over a week old while still applying it: the feed leg runs the real download policy over the recorded 503-then-mirror exchange of issue #40824, and the page leg runs the real composed `warning.mjs` with a fake DOM, chrome storage and clock. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { composeProtectionAssets } from "../browser/protection/build.mjs";
import {
  PHISHING_COMMIT_FEED,
  REPUTATION_FEEDS,
  downloadThreatFeed,
  staleListTime,
} from "../browser/protection/policy.mjs";

const NOW = Date.parse("2026-11-30T12:00:00Z");
const LAST_PUBLISHED = "2026-10-02T15:30:28Z"; // Phishing.Database's latest commit in issue #40824
const SHA = "a".repeat(40);
const RAW_LIST = `https://raw.githubusercontent.com/Phishing-Database/Phishing.Database/${SHA}/phishing-domains-ACTIVE.txt`;
const UNOPENED = "The page has not been opened.";
const UNAVAILABLE = `${UNOPENED} Protection updates are unavailable; this warning uses the last saved list.`;
const AGE_NOTE =
  " The threat list behind this warning was last updated on 2026-10-02 and may miss newer sites.";

/** The network of issue #40824: the primary phishing feed answers 503 and only the GitHub mirror answers; any other request is a test failure, never the network. */
const incidentFetch = (url: string | URL) => {
  const target = String(url);
  if (target.startsWith("https://phish.co.za/"))
    return Promise.resolve(new Response(null, { status: 503 }));
  if (target === PHISHING_COMMIT_FEED)
    return Promise.resolve(
      new Response(
        `<feed><entry><id>Grit::Commit/${SHA}</id><updated>${LAST_PUBLISHED}</updated></entry></feed>`,
      ),
    );
  if (target === RAW_LIST)
    return Promise.resolve(
      new Response(
        Array.from({ length: 1000 }, (_, i) => `${i}.phish.test`).join("\n"),
      ),
    );
  throw Error(`Unexpected request: ${target}`);
};

const output = { dir: "" };
let runs = 0;
afterEach(async () => {
  vi.restoreAllMocks();
  for (const name of ["location", "document", "chrome", "history", "window"])
    delete (globalThis as Record<string, unknown>)[name];
  await rm(output.dir, { recursive: true, force: true });
  output.dir = "";
});

/** Runs the real composed warning page against a saved protection record and returns the status text it rendered. */
async function renderStatus(protection: Record<string, unknown> | undefined) {
  output.dir = await mkdtemp(join(tmpdir(), "eliza-warning-"));
  const composed: Record<string, Buffer> = await composeProtectionAssets({
    "background.mjs": Buffer.from(""),
    "manifest.json": Buffer.from(
      JSON.stringify({ manifest_version: 3, name: "test", version: "1", permissions: [] }),
    ),
  });
  for (const name of ["policy.mjs", "warning.mjs"])
    await writeFile(join(output.dir, name), composed[name]);
  const elements = new Map<string, Record<string, unknown>>();
  Object.assign(globalThis, {
    location: { hash: "#https://bad.example/login" },
    document: {
      querySelector: (selector: string) => {
        if (!elements.has(selector))
          elements.set(selector, { textContent: "", hidden: false, disabled: false, focus: () => {} });
        return elements.get(selector);
      },
    },
    chrome: {
      storage: {
        local: {
          get: async () => (protection === undefined ? {} : { protection }),
        },
      },
      runtime: {},
      tabs: {},
    },
    history: { length: 1 },
    window: { top: 0, self: 0 },
  });
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  // A fresh URL per run makes the module evaluate again with the new record.
  await import(`${pathToFileURL(join(output.dir, "warning.mjs")).href}?run=${runs++}`);
  return String(elements.get("#status")?.textContent);
}

describe("warning page list-age note (issue #40824)", () => {
  it("carries the mirror's publication date when the primary phishing feed is down", async () => {
    const feed = REPUTATION_FEEDS.find((feed) => feed.id === "phishing");
    if (!feed) throw Error("Phishing feed is missing from the reputation feeds");
    const list = await downloadThreatFeed(feed, {
      fetchImpl: incidentFetch,
      now: () => NOW,
    });
    expect(list.publishedAt).toBe(Date.parse(LAST_PUBLISHED));
    expect(staleListTime(list.publishedAt, NOW)).toBe(Date.parse(LAST_PUBLISHED));
  });

  it("tells the user the date of a current list that is weeks old", async () => {
    expect(
      await renderStatus({ status: "current", publishedAt: Date.parse(LAST_PUBLISHED) }),
    ).toBe(UNOPENED + AGE_NOTE);
  });

  it("keeps the unavailable wording and still names the date of the saved list", async () => {
    expect(
      await renderStatus({ status: "unavailable", publishedAt: Date.parse(LAST_PUBLISHED) }),
    ).toBe(UNAVAILABLE + AGE_NOTE);
  });

  it.each([
    ["a list refreshed an hour ago", { status: "current", publishedAt: NOW - 3_600_000 }, UNOPENED],
    ["a list with no date", { status: "current", publishedAt: NaN }, UNOPENED],
    ["a date chrome.storage turned into null", { status: "current", publishedAt: null }, UNOPENED],
    ["a list dated ahead of the clock", { status: "current", publishedAt: NOW + 86_400_000 }, UNOPENED],
    ["no saved protection record", undefined, UNAVAILABLE],
  ])("adds no date note for %s", async (_name, protection, expected) => {
    expect(await renderStatus(protection)).toBe(expected);
  });
});
