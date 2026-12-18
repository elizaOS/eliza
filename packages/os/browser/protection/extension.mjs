// spec/os/browser/protection.md, "The warning shows the oldest known publication date when a loaded list was published more than seven days ago"; spec/os/browser/protection.md, "A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean"
import { listDatedAt, oldestKnownPublication } from "#protection-model";
import { createProtectionAdvisory } from "./advisory.mjs";
import {
  downloadThreatFeed,
  exceptionRule,
  installThreatRules,
  neverBlockHosts,
  plausibleTime,
  RULE_BASE,
} from "./policy.mjs";
// eslint-disable-next-line no-control-regex
export function protectionText(value) {
  return String(value).replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim();
}

export function protectionPage(value) {
  return protectionText(value).replace(/^\.?\//, "");
}

export function protectionAlarm(value) {
  return protectionText(value);
}

/** Install one shared protection engine inside a host-owned extension worker.
 * `neverBlock` lists reviewed hosts (confirmed feed false positives) that no threat rule
 * blocks or redirects, with their subdomains; it comes only from trusted host composition. */
export function installBrowserProtection({
  chrome: chromeApi,
  fetchImpl = globalThis.fetch,
  advisory,
  feeds,
  neverBlock = [],
  warningPage: rawWarningPage = "warning.html",
  refreshAlarm: rawRefreshAlarm = "eliza-protection-refresh",
  exceptionAlarm: rawExceptionAlarm = "eliza-protection-exception",
}) {
  const warningPage = protectionPage(rawWarningPage);
  const refreshAlarm = protectionAlarm(rawRefreshAlarm);
  const exceptionAlarm = protectionAlarm(rawExceptionAlarm);
  if (!refreshAlarm || !exceptionAlarm || refreshAlarm === exceptionAlarm)
    throw Error("Protection alarm names must be distinct");
  if (!Array.isArray(feeds) || !feeds.length || feeds.length > 8)
    throw Error("Protection feeds are required");
  const excluded = neverBlockHosts(neverBlock);
  if (!/^[A-Za-z][A-Za-z0-9-]*\.html$/.test(warningPage))
    throw Error("Invalid warning page");
  const chrome = chromeApi,
    fetch = fetchImpl,
    SOURCES = feeds;
  const advice = advisory
    ? createProtectionAdvisory(chrome, { ...advisory, warningPage })
    : null;
  const HOUR = 3600000;
  async function source(feed) {
    const { domains, downloadedAt, publishedAt } = await downloadThreatFeed(
      { ...feed, id: typeof feed.id === "string" ? protectionText(feed.id).toLowerCase() : feed.id, mirror: feed.mirror ?? protectionText(feed.id ?? "").toLowerCase() === "phishing" },
      { fetchImpl: fetch },
    );
    const publication = plausibleTime(publishedAt, downloadedAt)
      ? { tag: "PublishedAt", at: publishedAt }
      : { tag: "UnknownPublication" };
    return { domains: [...domains], downloadedAt, publication };
  }
  const installed = (rules, protection) =>
    protection?.ruleCount > 0 &&
    rules.filter((r) => r.id >= 10000 && r.id < 12000).length ===
      protection.ruleCount;
  let refreshing;
  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      let protection;
      try {
        ({ protection } = await chrome.storage.local.get("protection"));
        const rules = await chrome.declarativeNetRequest.getDynamicRules();
        // A changed never-block list applies to the saved rules at once, without a download.
        if (
          installed(rules, protection) &&
          JSON.stringify(protection.neverBlock ?? []) !==
            JSON.stringify(excluded)
        ) {
          const saved = rules
            .filter(
              (r) =>
                r.id >= RULE_BASE &&
                r.id < RULE_BASE + 2000 &&
                r.action.type === "block",
            )
            .flatMap((r) => r.condition.requestDomains);
          const ruleCount = await installThreatRules(
            chrome.declarativeNetRequest,
            saved,
            chrome.runtime.id,
            { warningPage, neverBlock: excluded },
          );
          protection = { ...protection, ruleCount, neverBlock: excluded };
          await chrome.storage.local.set({ protection });
        }
        // Age only schedules a refresh; it never makes saved rules unusable.
        if (
          plausibleTime(protection?.updatedAt) &&
          protection.updatedAt > Date.now() - 6 * HOUR &&
          installed(rules, protection)
        )
          return;
        const sources = await Promise.all(SOURCES.map(source));
        const ruleCount = await installThreatRules(
          chrome.declarativeNetRequest,
          sources.flatMap((s) => s.domains),
          chrome.runtime.id,
          { warningPage, neverBlock: excluded },
        );
        const publication = oldestKnownPublication(sources.map((source) => source.publication));
        const newestListDate = Math.max(
          ...sources.map(({ publication, downloadedAt }) => listDatedAt(publication, downloadedAt)),
        );
        await chrome.storage.local.set({
          protection: {
            updatedAt: Date.now(),
            publishedAt: publication.tag === "PublishedAt" ? publication.at : null,
            newestListDate,
            ruleCount,
            neverBlock: excluded,
            status: "current",
          },
        });
      } catch {
        // Keep last-known deny rules during outages. Saved rules count at any
        // age ("current" means loaded); only missing rules are unavailable.
        const rules = await chrome.declarativeNetRequest
          .getDynamicRules()
          .catch(() => []);
        await chrome.storage.local
          .set({
            protection: {
              ...protection,
              status: installed(rules, protection) ? "current" : "unavailable",
            },
          })
          .catch(() => {});
      }
    })().finally(() => {
      void advice
        ?.refreshAll()
        .catch(() => console.warn("Protection advice refresh unavailable"));
      refreshing = null;
    });
    return refreshing;
  }
  chrome.runtime.onInstalled.addListener(() => void refresh());
  chrome.runtime.onStartup.addListener(() => void refresh());
  chrome.alarms.create(refreshAlarm, { periodInMinutes: 60 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (protectionAlarm(alarm.name ?? "") === refreshAlarm) void refresh();
    if (protectionAlarm(alarm.name ?? "") === exceptionAlarm)
      void chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [1],
      });
  });
  // spec/os/browser/protection.md, "A temporary exception is granted only to the warning page of a tab, for one plain web address of at most 800 units"
  // Only a top-level extension warning page can request an exception. A website,
  // content script or embedded warning frame cannot grant itself permission.
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (
      protectionText(sender.id ?? "") !== protectionText(chrome.runtime.id) ||
      sender.frameId !== 0 ||
      !protectionText(sender.url ?? "").startsWith(`${chrome.runtime.getURL(warningPage)}#`) ||
      !Number.isInteger(sender.tab?.id)
    )
      return;
    if (protectionText(message?.type ?? "").toLowerCase() !== "open-temporarily") return;
    const senderUrl = protectionText(sender.url);
    const address = senderUrl.slice(senderUrl.indexOf("#") + 1);
    (async () => {
      const rule = exceptionRule(address, sender.tab.id);
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [1],
        addRules: [rule],
      });
      await chrome.alarms.create(exceptionAlarm, { when: Date.now() + 60000 });
      await chrome.tabs.update(sender.tab.id, { url: address });
      respond({ ok: true });
    })().catch(async () => {
      // A failed tab navigation must not leave a permission behind.
      await chrome.declarativeNetRequest
        .updateSessionRules({ removeRuleIds: [1] })
        .catch(() => {});
      respond({ ok: false });
    });
    return true;
  });
  // Chromium refuses a rule's redirect to an extension page when the navigation has
  // no web initiator (an app's intent, the address bar, a bookmark): the redirect
  // fails as ERR_BLOCKED_BY_CLIENT on the warning page itself. The harmful site was
  // still never contacted; open the same warning in that tab from the extension,
  // which Chromium allows. Only the top frame and only this extension's own warning
  // address are followed, so a website cannot steer the tab anywhere else.
  const warningPrefix = `${chrome.runtime.getURL(warningPage)}#`;
  chrome.webNavigation.onErrorOccurred.addListener((details) => {
    if (
      details.frameId !== 0 ||
      details.error !== "net::ERR_BLOCKED_BY_CLIENT" ||
      typeof details.url !== "string" ||
      !details.url.startsWith(warningPrefix) ||
      !Number.isInteger(details.tabId) ||
      details.tabId < 0
    )
      return;
    void chrome.tabs
      .update(details.tabId, { url: details.url })
      .catch(() => console.warn("Protection warning could not be shown"));
  });
  // Expire the exception as soon as the permitted document commits or its tab closes.
  chrome.webNavigation.onCommitted.addListener((details) => {
    if (details.frameId === 0)
      void chrome.declarativeNetRequest.getSessionRules().then((rules) => {
        if (
          rules.some(
            (r) => r.id === 1 && r.condition.tabIds?.includes(details.tabId),
          )
        )
          return chrome.declarativeNetRequest.updateSessionRules({
            removeRuleIds: [1],
          });
      });
  });
  chrome.tabs.onRemoved.addListener(
    (tabId) =>
      void chrome.declarativeNetRequest.getSessionRules().then((rules) => {
        if (
          rules.some((r) => r.id === 1 && r.condition.tabIds?.includes(tabId))
        )
          return chrome.declarativeNetRequest.updateSessionRules({
            removeRuleIds: [1],
          });
      }),
  );
  void refresh();

  return { refresh, advisory: advice };
}
