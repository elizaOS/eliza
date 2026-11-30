import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { buildBrowserProtection, warningCopy } from "../browser/protection/build.mjs";
import { createWebsiteReputation } from "../browser/protection/reputation.mjs";

const now = Date.parse("2026-11-30T12:00:00Z");
const published = "2026-10-02T15:30:28Z";
const sha = "a".repeat(40);
const primary = "https://phish.co.za/latest/phishing-domains-ACTIVE.txt";
const commits = "https://github.com/Phishing-Database/Phishing.Database/commits/master/phishing-domains-ACTIVE.txt.atom";
const mirror = `https://raw.githubusercontent.com/Phishing-Database/Phishing.Database/${sha}/phishing-domains-ACTIVE.txt`;
const domains = Array.from({ length: 1000 }, (_, i) => `${i}.phish.test`).join("\n");

it('Still block a site from the saved mirror when refresh fails (spec/os/browser/protection.md, "A failed refresh keeps the loaded list, and no refresh of a list starts within a minute of its last one ending")', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "eliza-protection-cache-"));
  const feed = {
    id: "phishing", mirror: true, url: primary, source: "Phishing.Database", threats: ["SOCIAL_ENGINEERING"],
  };
  const requests: string[] = [];
  const reputation = createWebsiteReputation({
    feeds: [feed], cacheDir, now: () => now,
    fetchImpl: (url) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      requests.push(target);
      switch (target) {
        case primary: return Promise.resolve(new Response(null, { status: 503 }));
        case commits: return Promise.resolve(new Response(`<feed><entry><id>Grit::Commit/${sha}</id><updated>${published}</updated></entry></feed>`));
        case mirror: return Promise.resolve(new Response(domains));
        default: throw Error("Unexpected feed request");
      }
    },
  });
  const blocked = {
    status: "blocked", scope: "domain", source: feed.source, threats: feed.threats,
  };
  try {
    await expect(reputation("https://0.phish.test/")).resolves.toEqual(blocked);
    expect(requests).toEqual([primary, commits, mirror]);
    const saved: unknown = JSON.parse(await readFile(join(cacheDir, "phishing.json"), "utf8"));
    expect(saved).toMatchObject({ publishedAt: Date.parse(published), downloadedAt: now });
    const offline = createWebsiteReputation({
      feeds: [feed], cacheDir, now: () => now + 6 * 60 * 60 * 1000,
      fetchImpl: () => Promise.resolve(new Response(null, { status: 503 })),
    });
    await offline.warmup();
    await expect(offline("https://0.phish.test/")).resolves.toEqual(blocked);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

it('Block a site from the daily NetAPI feed and name its source (spec/os/browser/protection.md, "A list is admitted only when it arrived whole, holds at least 1,000 hosts and at most one malformed line per hundred hosts"; spec/os/browser/protection.md, "Story: Check a site against the lists this device has loaded")', async () => {
  const feed = {
    id: "netapi", url: "https://netapi.com/api2/netapi-compromised-domains-short.txt",
    source: "NetAPI", threats: ["SOCIAL_ENGINEERING"],
  };
  const domains = Array.from({ length: 1000 }, (_, i) => `${i}.netapi.test`).join("\n");
  const reputation = createWebsiteReputation({
    feeds: [feed], now: () => now,
    fetchImpl: (url) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (target !== feed.url) throw Error("Unexpected feed request");
      return Promise.resolve(new Response(domains, {
        status: 200, headers: { "last-modified": "Mon, 30 Nov 2026 16:30:44 GMT" },
      }));
    },
  });
  await expect(reputation("https://0.netapi.test/")).resolves.toEqual({
    status: "blocked", scope: "domain", source: "NetAPI", threats: ["SOCIAL_ENGINEERING"],
  });
});

it('Require explicit confirmation before opening a blocked site temporarily (spec/os/browser/protection.md, "Story: Block known-bad sites without blocking unknown ones")', async () => {
  const assets = await mkdtemp(join(tmpdir(), "eliza-protection-warning-"));
  try {
    await buildBrowserProtection(assets);
    expect(warningCopy().feeds).toContain("NetAPI (CC-BY-4.0)");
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
      }, { publishedAt: Date.parse(published) });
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
      await page.goto(`${origin}/warning.html#https://0.phish.test/`);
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
  } finally {
    await rm(assets, { recursive: true, force: true });
  }
}, 30_000);
