import { expect, it } from "vitest";
import { driver as pageRequests } from "./drivers/os__browser__surface__pageRequests.ts";
import { driver as profiles } from "./drivers/os__browser__surface__profiles.ts";
import { driver as browserReturn } from "./drivers/os__signIn__browserReturn.ts";

it('Leave a failed browser sign-in out of deep links and preserve the original exchange (spec/os/signIn/browserReturn.md, "Story: Come back to the app after a failed browser sign-in"; spec/os/signIn/browserReturn.md, "Story: Complete a browser sign-in only for the client that started it")', async () => {
  await using signIn = browserReturn;
  await signIn.reset();
  const key = "device";
  const checks = { registered: true, originValid: true, proofValid: true, appLinkVerified: true };
  expect(await signIn.dispatch(key, { type: "start", client: 1, nonce: 7, checks })).toBe("accepted");
  const waiting = await signIn.observe(key);
  expect(await signIn.dispatch(key, { type: "failureReturned", cold: false })).toBe("accepted");
  expect(await signIn.observe(key)).toEqual(waiting);
  expect(await signIn.dispatch(key, { type: "failureReturned", cold: true })).toBe("accepted");
  expect(await signIn.observe(key)).toMatchObject({ record: waiting.record, attempt: { tag: "NoBrowserAttempt" }, links: { captured: 0, pending: 0 } });
  await signIn.dispatch(key, { type: "linkFollowed", cold: true });
  expect((await signIn.observe(key)).links).toEqual({ captured: 1, pending: 1 });
  expect(await signIn.dispatch(key, { type: "returned", client: 2, nonce: 7, burn: "Burned" })).toBe("refused");
  expect(await signIn.dispatch(key, { type: "returned", client: 1, nonce: 7, burn: "Burned" })).toBe("accepted");
  expect(await signIn.observe(key)).toMatchObject({ record: { tag: "NoRecord" }, attempt: { tag: "Handed", owner: "AdoptedOwner", client: 1 } });
}, 180_000);

it(`Share a profile only for one owner and wait for the cookie deletion result (spec/os/browser/surface/profiles.md, "Story: Keep two sites' storage apart unless I share a profile"; spec/os/browser/surface/profiles.md, "Story: Sign the device out of websites")`, async () => {
  await using browser = profiles;
  await browser.reset();
  const key = "profiles";
  const open = (owner: string, now: number) => browser.dispatch(key, { type: "createSurface", owner, key: "mail", now });
  await open("one", 1);
  await open("one", 2);
  await open("two", 3);
  expect((await browser.observe(key)).surfaces).toEqual([{ id: 1, profile: 1 }, { id: 2, profile: 1 }, { id: 3, profile: 2 }]);
  await browser.dispatch(key, { type: "purgeKey", owner: "one", key: "mail" });
  expect(await browser.observe(key)).toMatchObject({ surfaces: [{ id: 3, profile: 2 }], clearing: [1], answer: { tag: "NoAnswer" } });
  expect(await browser.dispatch(key, { type: "purgeEverything" })).toBe("refused");
  await browser.dispatch(key, { type: "cookiesRemoved", left: false });
  expect((await browser.observe(key)).answer).toEqual({ tag: "Cleared", purged: 1, clean: true });
  expect(await browser.dispatch(key, { type: "purgeEverything" })).toBe("accepted");
  await browser.dispatch(key, { type: "cookiesRemoved", left: true });
  expect(await browser.observe(key)).toMatchObject({ profiles: [], surfaces: [], answer: { tag: "Cleared", purged: 1, clean: false } });
}, 180_000);

it('Answer current page requests only once, reject stale answers and respect the user’s choices (spec/os/browser/surface/pageRequests.md, "Story: Answer what a page asks, once, only while it is mine"; spec/os/browser/surface/pageRequests.md, "Story: Let a site have the device, my files or a download only as I choose"; spec/os/browser/surface/pageRequests.md, "Story: Leave the page for another app or a full browser only when I choose")', async () => {
  await using page = pageRequests;
  await page.reset();
  const key = "surfaces";
  const realm = { owner: "profile", session: "tab", epoch: 1 };
  const id = "t1";
  const policy = { process: "IsolatedProcess", storage: { tag: "KeyedProfile", key: "account1" }, layer: "BelowHost", answersRequests: true, interceptsNavigation: false, loginFields: true, childWindows: true } as const;
  await page.dispatch(key, { type: "learnSupport", isolatedRenderer: true, multiProfile: true });
  await page.dispatch(key, { type: "reconcileOwner", realm, desiredIds: [] });
  await page.dispatch(key, { type: "createSurface", realm, id, policy, url: "https://example.test" });
  await page.dispatch(key, { type: "presentSurface", realm, id });
  await page.dispatch(key, { type: "pageAsks", id, kind: "SitePermission" });
  expect(await page.observeOutput?.(key)).toEqual([{ tag: "Asked", surface: id, request: 1, kind: "SitePermission" }]);
  await page.dispatch(key, { type: "answerSitePermission", id, realm, request: 1, grant: false });
  expect(await page.dispatch(key, { type: "answerSitePermission", id, realm, request: 1, grant: true })).toBe("refused");
  await page.dispatch(key, { type: "pageAsks", id, kind: "Download" });
  await page.dispatch(key, { type: "saveDownload", id, realm, request: 2 });
  await page.dispatch(key, { type: "downloadFinished", request: 2, published: true });
  expect(await page.observeOutput?.(key)).toEqual([{ tag: "DownloadFinished", surface: id, request: 2, saved: true }]);
  await page.dispatch(key, { type: "pageAsks", id, kind: "OtherApp" });
  expect(await page.dispatch(key, { type: "openExternalLink", id, realm: { ...realm, session: "other" }, request: 3, found: true })).toBe("refused");
  expect(await page.dispatch(key, { type: "openExternalLink", id, realm, request: 3, found: true })).toBe("accepted");
  await page.dispatch(key, { type: "pageAsks", id, kind: "Dialog" });
  await page.dispatch(key, { type: "pauseSurface", id, realm });
  expect(await page.dispatch(key, { type: "answerDialog", id, realm, request: 4, accept: true })).toBe("refused");
  expect((await page.observe(key)).requests.map((request) => request.status)).toEqual([
    { tag: "PermissionAnswered", answer: "Denied" }, { tag: "Saved" }, { tag: "Dispatched" }, { tag: "DialogCancelled" },
  ]);
  await page.dispatch(key, { type: "pageAsks", id, kind: "BlockedSignIn" });
  expect(await page.dispatch(key, { type: "openIdentityProvider", id, realm, request: 5, browser: "OpensBesideTheApp" })).toBe("accepted");
  expect(await page.observeOutput?.(key)).toEqual([{ tag: "BrowserOpened", surface: id, href: "https://example.test", reportsClosing: true }]);
  expect(await page.dispatch(key, { type: "openPageInBrowser", id, realm, browser: "OpensBesideTheApp" })).toBe("accepted");
  expect(await page.dispatch(key, { type: "browserClosed", position: 2 })).toBe("refused");
  for (const position of [1, 0]) {
    expect(await page.dispatch(key, { type: "browserClosed", position })).toBe("accepted");
    expect(await page.observeOutput?.(key)).toEqual([{ tag: "BrowserClosed", surface: id }]);
  }
  expect(await page.dispatch(key, { type: "browserClosed", position: 0 })).toBe("refused");
  expect(await page.dispatch(key, { type: "openPageInBrowser", id, realm: { ...realm, session: "other" }, browser: "OpensBesideTheApp" })).toBe("refused");
  await page.dispatch(key, { type: "openPageInBrowser", id, realm, browser: "NoOtherBrowser" });
  expect((await page.observe(key)).browsers).toEqual([]);
  await page.dispatch(key, { type: "openPageInBrowser", id, realm, browser: "OpensAsItsOwnApp" });
  expect(await page.observeOutput?.(key)).toEqual([{ tag: "BrowserOpened", surface: id, href: "https://example.test", reportsClosing: false }]);
  expect((await page.observe(key)).browsers).toEqual([]);
  expect(await page.dispatch(key, { type: "browserClosed", position: 0 })).toBe("refused");
  await page.dispatch(key, { type: "openPageInBrowser", id, realm, browser: "OpensBesideTheApp" });
  await page.dispatch(key, { type: "destroySurface", id, realm });
  await page.dispatch(key, { type: "browserClosed", position: 0 });
  expect(await page.observeOutput?.(key)).toEqual([]);
}, 180_000);

it('Hold a tapped window for one claim under its opener’s options (spec/os/browser/surface/pageRequests.md, "Story: Open a window the page asks for, and come back from it"; spec/os/browser/surface/lifecycle.md, "Story: Keep the window a page opened as a page of its own")', async () => {
  await using page = pageRequests;
  await page.reset();
  const key = "windows";
  const realm = { owner: "profile", session: "tab", epoch: 1 };
  const policy = { process: "IsolatedProcess", storage: { tag: "KeyedProfile", key: "account1" }, layer: "BelowHost", answersRequests: true, interceptsNavigation: false, loginFields: true, childWindows: true } as const;
  await page.dispatch(key, { type: "learnSupport", isolatedRenderer: true, multiProfile: true });
  await page.dispatch(key, { type: "reconcileOwner", realm, desiredIds: [] });
  expect(await page.dispatch(key, { type: "createSurface", realm, id: "t1", policy: { ...policy, storage: { tag: "FreshProfile" } }, url: "https://example.test" })).toBe("refused");
  await page.dispatch(key, { type: "createSurface", realm, id: "t1", policy, url: "https://example.test" });
  expect(await page.dispatch(key, { type: "pageOpensWindow", id: "t1", tapped: true })).toBe("refused");
  await page.dispatch(key, { type: "presentSurface", realm, id: "t1" });
  expect(await page.dispatch(key, { type: "pageOpensWindow", id: "t1", tapped: false })).toBe("refused");
  expect(await page.dispatch(key, { type: "pageOpensWindow", id: "t1", tapped: true })).toBe("accepted");
  expect(await page.observeOutput?.(key)).toEqual([{ tag: "Asked", surface: "t1", request: 1, kind: "NewWindow" }]);
  const claim = { type: "claimWindow", realm, opener: "t1", request: 1, id: "t2", policy } as const;
  expect(await page.dispatch(key, { ...claim, policy: { ...policy, loginFields: false } })).toBe("refused");
  expect(await page.dispatch(key, claim)).toBe("accepted");
  expect(await page.dispatch(key, { ...claim, id: "t3" })).toBe("refused");
  expect((await page.observe(key)).host.surfaces).toMatchObject([{ id: "t1", fromWindow: false }, { id: "t2", fromWindow: true, policy }]);
  await page.dispatch(key, { type: "pageOpensWindow", id: "t1", tapped: true });
  await page.dispatch(key, { type: "pageStarted", id: "t1", href: "https://example.test/next" });
  expect(await page.dispatch(key, { ...claim, request: 2, id: "t3" })).toBe("refused");
}, 180_000);
