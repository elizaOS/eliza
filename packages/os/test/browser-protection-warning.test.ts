import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildBrowserProtection, warningCopy } from "../browser/protection/build.mjs";
import { REPUTATION_FEEDS } from "../browser/protection/policy.mjs";
import { createWebsiteReputation } from "../browser/protection/reputation.mjs";

const now = Date.parse("2026-11-30T12:00:00Z");
const day = 24 * 60 * 60 * 1000;
const certEndpoint = "https://hole.cert.pl/domains/v2/domains.txt";
const certPublished = "Tue, 13 Oct 2026 15:30:28 GMT";
const threatsPublished = "30 Nov 2026 06:00 UTC";
const domains = (zone: string) => Array.from({ length: 1000 }, (_, i) => `${i}.${zone}.test`).join("\n");
const feedUrl = (input: Parameters<typeof fetch>[0]) => typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
const refreshAge = 6 * 60 * 60 * 1000;
const offlineFetch = (requests: string[]) => (url: Parameters<typeof fetch>[0]) => {
  requests.push(feedUrl(url));
  return Promise.resolve(new Response(null, { status: 503 }));
};
let assets = "";
beforeAll(async () => {
  assets = await mkdtemp(join(tmpdir(), "eliza-protection-assets-"));
  await buildBrowserProtection(assets);
}, 30_000);
afterAll(() => rm(assets, { recursive: true, force: true }));

async function pageAdvice(protection: unknown): Promise<unknown> {
  const loaded: unknown = await import(pathToFileURL(join(assets, "advisory.mjs")).href);
  if (!(typeof loaded === "object" && loaded !== null && "createProtectionAdvisory" in loaded && typeof loaded.createProtectionAdvisory === "function"))
    throw Error("Missing advisory entry");
  const create = loaded.createProtectionAdvisory as (api: unknown) => { refreshAll(): Promise<unknown> };
  const page = "https://shop.example.test/";
  const event = { addListener: () => undefined };
  const drawn: unknown[] = [];
  await create({
    runtime: { id: "extension", getURL: (name: string) => `chrome-extension://extension/${name}`, onMessage: event },
    storage: { local: { get: () => Promise.resolve({ protection }) } },
    tabs: { query: () => Promise.resolve([{ id: 1, url: page }]), get: (id: number) => Promise.resolve({ id, url: page }), onRemoved: event },
    webNavigation: { onCommitted: event, onHistoryStateUpdated: event, getFrame: () => Promise.resolve({ documentId: "page", url: page }) },
    scripting: { executeScript: ({ args }: { args: [unknown] }) => { drawn.push(args[0]); return Promise.resolve([{ frameId: 0, documentId: "page" }]); } },
  }).refreshAll();
  return drawn.at(-1);
}

it('Check a site against the loaded lists, and still block from a saved or stale list without vouching for it (spec/os/browser/protection.md, "Story: Check a site against the lists this device has loaded"; spec/os/browser/protection.md, "A failed refresh keeps the loaded list, and no refresh of a list starts within a minute of its last one ending"; spec/os/browser/protection.md, "A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean"; spec/os/browser/protection.md, "A page shows look-alike advice always, unscanned advice only as the build chose, and a mark only for the same finding and a bound owner")', async () => {
  const threats = REPUTATION_FEEDS.find(({ id }) => id === "threats");
  if (!threats) throw Error("Missing the default threat feed");
  const feeds = REPUTATION_FEEDS;
  const cacheDir = await mkdtemp(join(tmpdir(), "eliza-protection-cache-"));
  const requests: string[] = [];
  const reputation = createWebsiteReputation({
    feeds, cacheDir, now: () => now,
    fetchImpl: (url) => {
      const target = feedUrl(url);
      requests.push(target);
      switch (target) {
        case threats.url: return Promise.resolve(new Response(`# Last modified: ${threatsPublished}\n${domains("threats")}`));
        case certEndpoint: return Promise.resolve(new Response(domains("cert"), {
          headers: { "Content-Type": "text/plain", "Last-Modified": certPublished },
        }));
        default: throw Error("Unexpected feed request");
      }
    },
  });
  const threatsBlock = {
    status: "blocked", scope: "domain", source: "HaGeZi TIF Mini", threats: ["MALWARE_OR_SCAM"],
  };
  const certBlock = {
    status: "blocked", scope: "domain", source: "CERT Polska", threats: ["SOCIAL_ENGINEERING"],
  };
  try {
    await expect(reputation("https://0.threats.test/")).resolves.toEqual(threatsBlock);
    await expect(reputation("https://0.cert.test/")).resolves.toEqual(certBlock);
    await expect(reputation("https://unlisted.example.test/")).resolves.toEqual({
      status: "no-known-threat", scope: "domain", source: "HaGeZi TIF Mini",
    });
    expect(requests.toSorted()).toEqual([certEndpoint, threats.url].toSorted());
    const certCache = join(cacheDir, "cert-polska.json");
    const certCacheText = await readFile(certCache, "utf8");
    const savedCert: unknown = JSON.parse(certCacheText);
    expect(savedCert).toMatchObject({ url: certEndpoint, publishedAt: Date.parse(certPublished), downloadedAt: now });
    const offlineRequests: string[] = [];
    const offline = createWebsiteReputation({ feeds, cacheDir, now: () => now + refreshAge, fetchImpl: offlineFetch(offlineRequests) });
    await offline.warmup();
    expect(offlineRequests.filter((url) => url === certEndpoint)).toEqual([certEndpoint]);
    await expect(offline("https://0.threats.test/")).resolves.toEqual(threatsBlock);
    await expect(offline("https://0.cert.test/")).resolves.toEqual(certBlock);
    await expect(readFile(certCache, "utf8")).resolves.toBe(certCacheText);
    const stale = createWebsiteReputation({ feeds, cacheDir, now: () => now + 8 * day, fetchImpl: offlineFetch([]) });
    await stale.warmup();
    await expect(stale("https://0.threats.test/")).resolves.toEqual(threatsBlock);
    await expect(stale("https://unlisted.example.test/")).resolves.toEqual({ status: "unavailable", reason: "feed-stale" });
    const loadedAt = Date.now();
    expect(await pageAdvice({ status: "current", updatedAt: loadedAt, publishedAt: loadedAt - day, ruleCount: 2 })).toBeNull();
    expect(await pageAdvice({ status: "current", updatedAt: loadedAt, publishedAt: loadedAt - 8 * day, ruleCount: 2 })).toMatchObject({ origin: "https://shop.example.test" });
    expect(await pageAdvice({ status: "current", updatedAt: loadedAt - 8 * day, publishedAt: null, ruleCount: 2 })).toMatchObject({ origin: "https://shop.example.test" });
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

it('Require explicit confirmation before opening a blocked site temporarily (spec/os/browser/protection.md, "Story: Block known-bad sites without blocking unknown ones"; spec/os/browser/protection.md, "The warning shows the oldest known publication date when a loaded list was published more than seven days ago")', async () => {
  expect(warningCopy().feeds).toContain("CERT Polska (CERT Polska Warning List terms)");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const messages: unknown[] = [];
    await page.exposeFunction("sendWarningCommand", (message: unknown) => {
      messages.push(message);
      return { ok: true };
    });
    await page.addInitScript(({ publishedAt }) => {
      const sendMessage: unknown = Reflect.get(globalThis, "sendWarningCommand");
      if (typeof sendMessage !== "function") throw Error("Missing warning command boundary");
      const browserApi = {
        storage: { local: { get: () => Promise.resolve({ protection: { status: "current", publishedAt } }) } },
        runtime: { sendMessage },
      };
      Object.assign(globalThis, { chrome: browserApi });
    }, { publishedAt: Date.parse(certPublished) });
    await page.clock.setFixedTime(new Date(now));
    const origin = "https://warning.example.test";
    await page.route("**/*", async (route) => {
      switch (new URL(route.request().url()).pathname) {
        case "/warning.html": return route.fulfill({ path: join(assets, "warning.html"), contentType: "text/html" });
        case "/warning.css": return route.fulfill({ path: join(assets, "warning.css"), contentType: "text/css" });
        case "/warning.mjs": return route.fulfill({ path: join(assets, "warning.mjs"), contentType: "text/javascript" });
        default: return route.abort();
      }
    });
    await page.goto(`${origin}/warning.html#https://0.cert.test/`);
    await expect.poll(() => page.getByRole("status").textContent()).toContain("2026-10-13");
    await page.locator("main details:first-of-type summary").click();
    const ask = page.locator("#ask");
    const confirm = page.locator("#confirm");
    await ask.click();
    await confirm.waitFor({ state: "visible", timeout: 2000 });
    await page.locator("#cancel").click();
    expect(await confirm.isVisible()).toBe(false);
    expect(messages).toEqual([]);
    await ask.click();
    await confirm.click();
    await expect.poll(() => messages).toEqual([{ type: "open-temporarily" }]);
  } finally {
    await browser.close();
  }
}, 30_000);
