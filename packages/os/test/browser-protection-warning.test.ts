import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildBrowserProtection, warningCopy } from "../browser/protection/build.mjs";
import { REPUTATION_FEEDS } from "../browser/protection/policy.mjs";
import { createWebsiteReputation } from "../browser/protection/reputation.mjs";

const now = Date.parse("2026-11-30T12:00:00Z");
const day = 24 * 60 * 60 * 1000;
const published = "2026-10-02T15:30:28Z";
const sha = "a".repeat(40);
const primary = "https://phish.co.za/latest/phishing-domains-ACTIVE.txt";
const commits = "https://github.com/Phishing-Database/Phishing.Database/commits/master/phishing-domains-ACTIVE.txt.atom";
const mirror = `https://raw.githubusercontent.com/Phishing-Database/Phishing.Database/${sha}/phishing-domains-ACTIVE.txt`;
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
  await buildBrowserProtection(assets, { advisory: {} });
}, 30_000);
afterAll(() => rm(assets, { recursive: true, force: true }));

function pagePort(previous: unknown) {
  const extension = "a".repeat(32);
  const page = "https://shop.example.test/";
  const event = { addListener: () => undefined };
  const drawn: unknown[] = [];
  let protection = previous;
  let rules: readonly { readonly id: number }[] = [];
  const chrome = {
    runtime: { id: extension, getURL: (name: string) => `chrome-extension://${extension}/${name}`, onMessage: event, onInstalled: event, onStartup: event },
    storage: { local: {
      get: () => Promise.resolve({ protection }),
      set: (saved: { readonly protection: unknown }) => { protection = saved.protection; return Promise.resolve(); },
    } },
    declarativeNetRequest: {
      getDynamicRules: () => Promise.resolve(rules),
      updateDynamicRules: ({ addRules }: { readonly addRules: typeof rules }) => { rules = addRules; return Promise.resolve(); },
    },
    alarms: { create: () => undefined, onAlarm: event },
    tabs: { query: () => Promise.resolve([{ id: 1, url: page }]), get: (id: number) => Promise.resolve({ id, url: page }), onRemoved: event },
    webNavigation: { onCommitted: event, onHistoryStateUpdated: event, onErrorOccurred: event, getFrame: () => Promise.resolve({ documentId: "page", url: page }) },
    scripting: { executeScript: ({ args }: { args: [unknown] }) => { drawn.push(args[0]); return Promise.resolve([{ frameId: 0, documentId: "page" }]); } },
  };
  return { chrome, drawn: () => drawn.at(-1), saved: () => protection, rules: () => rules };
}

async function pageAdvice(protection: unknown): Promise<unknown> {
  const loaded: unknown = await import(pathToFileURL(join(assets, "advisory.mjs")).href);
  if (!(typeof loaded === "object" && loaded !== null && "createProtectionAdvisory" in loaded && typeof loaded.createProtectionAdvisory === "function"))
    throw Error("Missing advisory entry");
  const create = loaded.createProtectionAdvisory as (api: unknown) => { refreshAll(): Promise<unknown> };
  const page = pagePort(protection);
  await create(page.chrome).refreshAll();
  return page.drawn();
}

async function installedAdvice(
  caseId: string,
  fetchImpl: typeof fetch,
  afterLoad?: (context: {
    refresh: () => Promise<unknown>;
    saved: () => unknown;
    rules: () => readonly { readonly id: number }[];
  }) => Promise<void>,
) {
  const page = pagePort(undefined);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubGlobal("chrome", page.chrome);
  vi.stubGlobal("fetch", fetchImpl);
  try {
    const url = pathToFileURL(join(assets, "background.mjs"));
    url.searchParams.set("fixture", caseId);
    const loaded: unknown = await import(url.href);
    if (!(typeof loaded === "object" && loaded !== null && "protection" in loaded)) throw Error("Missing installed protection");
    const { protection } = loaded;
    if (!(typeof protection === "object" && protection !== null && "refresh" in protection && typeof protection.refresh === "function" && "advisory" in protection))
      throw Error("Missing protection refresh");
    const { advisory } = protection;
    if (!(typeof advisory === "object" && advisory !== null && "refreshAll" in advisory && typeof advisory.refreshAll === "function"))
      throw Error("Missing installed advisory");
    const refresh = protection.refresh as () => Promise<unknown>;
    await refresh();
    await (advisory.refreshAll as () => Promise<unknown>)();
    if (afterLoad) await afterLoad({ refresh, saved: page.saved, rules: page.rules });
    return { drawn: page.drawn(), saved: page.saved(), rules: page.rules() };
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}

it('Check a site against the loaded lists, and still block from a saved or stale list without vouching for it (spec/os/browser/protection.md, "Story: Check a site against the lists this device has loaded"; spec/os/browser/protection.md, "A failed refresh keeps the loaded list, and no refresh of a list starts within a minute of its last one ending"; spec/os/browser/protection.md, "A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean"; spec/os/browser/protection.md, "A page shows look-alike advice always, unscanned advice only as the build chose, and a mark only for the same finding and a bound owner")', async () => {
  const threats = REPUTATION_FEEDS.find(({ id }) => id === "threats");
  if (!threats) throw Error("Missing the default threat feed");
  const feeds = REPUTATION_FEEDS;
  const cacheDir = await mkdtemp(join(tmpdir(), "eliza-protection-cache-"));
  const requests: string[] = [];
  const fromFeeds = (datedAt: string | undefined, seen: string[] = []): typeof fetch => (url, init) => {
    const target = feedUrl(url);
    seen.push(target);
    expect(init?.redirect).toBe("error");
    const publication = datedAt === undefined ? "" : `# Last modified: ${datedAt}\n`;
    switch (target) {
      case primary: return Promise.resolve(new Response(null, { status: 503 }));
      case commits: return Promise.resolve(new Response(`<feed><entry><id>Grit::Commit/${sha}</id><updated>${published}</updated></entry></feed>`));
      case mirror: return Promise.resolve(new Response(domains("phish")));
      case threats.url: return Promise.resolve(new Response(`${publication}${domains("threats")}`));
      case certEndpoint: return Promise.resolve(new Response(domains("cert"), {
        headers: { "Content-Type": "text/plain", "Last-Modified": certPublished },
      }));
      default: throw Error("Unexpected feed request");
    }
  };
  const reputation = createWebsiteReputation({
    feeds, cacheDir, now: () => now,
    fetchImpl: fromFeeds(threatsPublished, requests),
  });
  const threatsBlock = {
    status: "blocked", scope: "domain", source: "HaGeZi TIF Mini", threats: ["MALWARE_OR_SCAM"],
  };
  const certBlock = {
    status: "blocked", scope: "domain", source: "CERT Polska", threats: ["SOCIAL_ENGINEERING"],
  };
  const mirrorBlock = {
    status: "blocked", scope: "domain", source: "Phishing.Database", threats: ["SOCIAL_ENGINEERING"],
  };
  try {
    await expect(reputation("https://0.phish.test/")).resolves.toEqual(mirrorBlock);
    await expect(reputation("https://0.threats.test/")).resolves.toEqual(threatsBlock);
    await expect(reputation("https://0.cert.test/")).resolves.toEqual(certBlock);
    await expect(reputation("https://unlisted.example.test/")).resolves.toEqual({
      status: "no-known-threat", scope: "domain", source: "HaGeZi TIF Mini",
    });
    expect(requests.toSorted()).toEqual([primary, commits, mirror, certEndpoint, threats.url].toSorted());
    expect(requests.filter((url) => [primary, commits, mirror].includes(url))).toEqual([primary, commits, mirror]);
    const phishingCache = join(cacheDir, "phishing.json");
    const phishingCacheText = await readFile(phishingCache, "utf8");
    const savedMirror: unknown = JSON.parse(phishingCacheText);
    expect(savedMirror).toMatchObject({ publishedAt: Date.parse(published), downloadedAt: now });
    const certCache = join(cacheDir, "cert-polska.json");
    const certCacheText = await readFile(certCache, "utf8");
    const savedCert: unknown = JSON.parse(certCacheText);
    expect(savedCert).toMatchObject({ url: certEndpoint, publishedAt: Date.parse(certPublished), downloadedAt: now });
    const malformedMirrorFetch = (seen: string[]): typeof fetch => (url, init) => {
      const target = feedUrl(url);
      if (target === mirror) {
        seen.push(target);
        expect(init?.redirect).toBe("error");
        return Promise.resolve(new Response("only-one.example.test\nnot valid host\n", { status: 200 }));
      }
      return fromFeeds(threatsPublished, seen)(url, init);
    };
    const malformedRequests: string[] = [];
    const afterBadMirror = createWebsiteReputation({
      feeds,
      cacheDir,
      now: () => now + refreshAge,
      fetchImpl: malformedMirrorFetch(malformedRequests),
    });
    await afterBadMirror.warmup();
    expect(malformedRequests.filter((url) => [primary, commits, mirror].includes(url))).toEqual([primary, commits, mirror]);
    await expect(afterBadMirror("https://0.phish.test/")).resolves.toEqual(mirrorBlock);
    await expect(afterBadMirror("https://only-one.example.test/")).resolves.toMatchObject({ status: "no-known-threat" });
    await expect(readFile(phishingCache, "utf8")).resolves.toBe(phishingCacheText);
    const tamperedCacheDir = await mkdtemp(join(tmpdir(), "eliza-protection-tampered-"));
    try {
      const badBody = "only-one.example.test\nnot valid host\n";
      await writeFile(
        join(tamperedCacheDir, "phishing.json"),
        JSON.stringify({
          version: 1,
          url: primary,
          publishedAt: Date.parse(published),
          downloadedAt: now,
          sha256: createHash("sha256").update(badBody).digest("hex"),
          body: badBody,
        }),
      );
      const fromTampered = createWebsiteReputation({
        feeds: [feeds[0]],
        cacheDir: tamperedCacheDir,
        now: () => now,
        fetchImpl: offlineFetch([]),
      });
      await expect(fromTampered("https://only-one.example.test/")).resolves.toEqual({
        status: "unavailable",
        reason: "feed-unavailable",
      });
    } finally {
      await rm(tamperedCacheDir, { recursive: true, force: true });
    }
    const offlineRequests: string[] = [];
    const offline = createWebsiteReputation({ feeds, cacheDir, now: () => now + 2 * refreshAge, fetchImpl: offlineFetch(offlineRequests) });
    await offline.warmup();
    expect(offlineRequests.filter((url) => url === certEndpoint)).toEqual([certEndpoint]);
    await expect(offline("https://0.phish.test/")).resolves.toEqual(mirrorBlock);
    await expect(offline("https://0.threats.test/")).resolves.toEqual(threatsBlock);
    await expect(offline("https://0.cert.test/")).resolves.toEqual(certBlock);
    await expect(readFile(phishingCache, "utf8")).resolves.toBe(phishingCacheText);
    const stale = createWebsiteReputation({ feeds, cacheDir, now: () => now + 8 * day, fetchImpl: offlineFetch([]) });
    await stale.warmup();
    await expect(stale("https://0.threats.test/")).resolves.toEqual(threatsBlock);
    await expect(stale("https://unlisted.example.test/")).resolves.toEqual({ status: "unavailable", reason: "feed-stale" });
    const futureDated = createWebsiteReputation({ feeds, cacheDir, now: () => now + 9 * day, fetchImpl: fromFeeds("1 Jan 2030 00:00 UTC") });
    await futureDated.warmup();
    await expect(futureDated("https://unlisted.example.test/")).resolves.toMatchObject({ status: "no-known-threat" });
    const futureStale = createWebsiteReputation({ feeds, cacheDir, now: () => now + 17 * day, fetchImpl: offlineFetch([]) });
    await futureStale.warmup();
    await expect(futureStale("https://unlisted.example.test/")).resolves.toEqual({ status: "unavailable", reason: "feed-stale" });
    const loadedAt = Date.now();
    expect(await pageAdvice({ status: "current", updatedAt: loadedAt, publishedAt: loadedAt - day, ruleCount: 2 })).toBeNull();
    expect(await pageAdvice({ status: "current", updatedAt: loadedAt, publishedAt: loadedAt - 8 * day, ruleCount: 2 })).toMatchObject({ origin: "https://shop.example.test" });
    expect(await pageAdvice({ status: "current", updatedAt: loadedAt - 8 * day, publishedAt: null, ruleCount: 2 })).toMatchObject({ origin: "https://shop.example.test" });
    const browserRequests: string[] = [];
    let failMirror = false;
    const mixed = await installedAdvice(
      "mixed",
      (url, init) => {
        if (failMirror && feedUrl(url) === mirror) {
          browserRequests.push(feedUrl(url));
          return Promise.resolve(new Response("only-one.example.test\nnot valid host\n", { status: 200 }));
        }
        return fromFeeds(threatsPublished, browserRequests)(url, init);
      },
      async ({ refresh, saved, rules }) => {
        expect(browserRequests.toSorted()).toEqual([primary, commits, mirror, certEndpoint, threats.url].toSorted());
        const beforeRules = rules();
        const beforeSaved = saved();
        failMirror = true;
        vi.setSystemTime(now + refreshAge + 1);
        await refresh();
        expect(rules()).toEqual(beforeRules);
        expect(saved()).toEqual(beforeSaved);
      },
    );
    expect(browserRequests.filter((url) => url === mirror)).toEqual([mirror, mirror]);
    expect(mixed.saved).toMatchObject({ status: "current", publishedAt: Date.parse(published), ruleCount: 4 });
    expect(mixed.drawn).toBeNull();
    const undated = await installedAdvice("undated", fromFeeds(undefined));
    expect(undated.saved).toMatchObject({ status: "current", publishedAt: Date.parse(published), ruleCount: 4 });
    expect(undated.drawn).toBeNull();
    const old = await installedAdvice("old", fromFeeds(certPublished));
    expect(old.saved).toMatchObject({ status: "current", publishedAt: Date.parse(published), ruleCount: 4 });
    expect(old.drawn).toMatchObject({ origin: "https://shop.example.test" });
    expect(await pageAdvice({ status: "current", updatedAt: loadedAt, publishedAt: loadedAt - day, newestListDate: null, ruleCount: 2 })).toMatchObject({ origin: "https://shop.example.test" });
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
      return { ok: messages.length > 1 };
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
    const stale = page.locator(`[data-story='spec/os/browser/protection.md, "Story: Check a site against the lists this device has loaded"'][data-quint="publishedListIsStale"]`);
    await expect.poll(() => page.getByRole("status").and(stale).textContent()).toContain("2026-10-13");
    const exception = page.locator(`[data-story='spec/os/browser/protection.md, "Story: Block known-bad sites without blocking unknown ones"'][data-quint="decideException"]`);
    const disclosure = page.getByRole("group").and(exception);
    await disclosure.locator("summary").click();
    const ask = disclosure.getByRole("button", { name: "Open anyway…", exact: true }).and(exception);
    const confirm = disclosure.getByRole("button", { name: "Open this page temporarily", exact: true }).and(exception);
    await ask.click();
    await confirm.waitFor({ state: "visible", timeout: 2000 });
    await disclosure.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(await confirm.isVisible()).toBe(false);
    expect(await ask.evaluate((button) => button === document.activeElement)).toBe(true);
    expect(messages).toEqual([]);
    await ask.click();
    await confirm.click();
    await expect.poll(() => messages).toEqual([{ type: "open-temporarily" }]);
    const failure = page.getByRole("alert").and(exception);
    await expect.poll(() => failure.textContent()).toContain("This page could not be opened");
    expect(await page.getByRole("status").and(stale).textContent()).toContain("2026-10-13");
    expect(await page.getByRole("button", { name: "Go back", exact: true }).evaluate((button) => button === document.activeElement)).toBe(true);
    expect(await confirm.isEnabled()).toBe(true);
    await confirm.click();
    await expect.poll(() => messages).toEqual([{ type: "open-temporarily" }, { type: "open-temporarily" }]);
    await expect.poll(() => confirm.isEnabled()).toBe(true);
    expect(await failure.isVisible()).toBe(false);
    expect(await page.getByRole("status").and(stale).textContent()).toContain("2026-10-13");
    await page.goto(`${origin}/warning.html?invalid#bad-address`);
    await disclosure.locator("summary").click();
    expect(await ask.isDisabled()).toBe(true);
    expect(await confirm.isVisible()).toBe(false);
    expect(messages).toEqual([{ type: "open-temporarily" }, { type: "open-temporarily" }]);
  } finally {
    await browser.close();
  }
}, 30_000);
