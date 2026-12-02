/** Shared Chromium DNR mechanism. Never truncate a feed to fit a quota. */
export const RULE_BASE = 10000,
  MAX_DOMAINS = 1200000,
  CHUNK = 2000;
const validHost = (host) =>
  typeof host === "string" &&
  host.length <= 253 &&
  host.includes(".") &&
  host
    .split(".")
    .every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l));
/** Reviewed hosts a consumer never blocks (confirmed feed false positives), sorted and
 * deduplicated. Each is a lowercase hostname. Chromium's `excludedRequestDomains` also
 * covers its subdomains, compared by whole labels, so a lookalike or a parent domain is
 * never excluded. */
export function neverBlockHosts(neverBlock = []) {
  if (
    !Array.isArray(neverBlock) ||
    neverBlock.length > 100 ||
    !neverBlock.every(validHost)
  )
    throw Error("Invalid never-block hosts");
  return [...new Set(neverBlock)].sort();
}
export function compileThreatRules(
  domains,
  extensionId,
  { warningPage = "warning.html", neverBlock = [] } = {},
) {
  if (!/^[a-z][a-z0-9-]*\.html$/.test(warningPage))
    throw Error("Invalid warning page");
  if (!/^[a-p]{32}$/.test(extensionId))
    throw Error("Invalid extension identity");
  const excluded = neverBlockHosts(neverBlock);
  const exclude = excluded.length ? { excludedRequestDomains: excluded } : {};
  const unique = [...new Set(domains)].sort();
  if (!unique.length || unique.length > MAX_DOMAINS)
    throw Error("Invalid threat list size");
  for (const host of unique)
    if (!validHost(host)) throw Error("Invalid threat domain");
  const rules = [];
  for (let i = 0; i < unique.length; i += CHUNK) {
    const requestDomains = unique.slice(i, i + CHUNK),
      offset = 2 * (i / CHUNK);
    rules.push({
      id: RULE_BASE + offset,
      priority: 1,
      action: { type: "block" },
      condition: {
        requestDomains,
        ...exclude,
        excludedResourceTypes: ["main_frame"],
      },
    });
    rules.push({
      id: RULE_BASE + offset + 1,
      priority: 2,
      action: {
        type: "redirect",
        redirect: {
          regexSubstitution: `chrome-extension://${extensionId}/${warningPage}#\\1`,
        },
      },
      condition: {
        requestDomains,
        ...exclude,
        resourceTypes: ["main_frame"],
        regexFilter: "^(https?://.*)$",
      },
    });
  }
  return rules;
}
export function exceptionRule(address, tabId) {
  const url = new URL(address);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href.length > 800 ||
    !Number.isSafeInteger(tabId) ||
    tabId < 0
  )
    throw Error("Cannot open this address with a temporary exception");
  url.hash = "";
  return {
    id: 1,
    priority: 100,
    action: { type: "allow" },
    condition: {
      tabIds: [tabId],
      resourceTypes: ["main_frame"],
      requestMethods: ["get"],
      regexFilter: `^${url.href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
      isUrlFilterCaseSensitive: true,
    },
  };
}
export async function installThreatRules(api, domains, extensionId, options) {
  const addRules = compileThreatRules(domains, extensionId, options);
  const current = await api.getDynamicRules();
  // This module owns only its reserved interval. Preserve other component rules.
  const removeRuleIds = current
    .filter((r) => r.id >= RULE_BASE && r.id < RULE_BASE + 2000)
    .map((r) => r.id);
  await api.updateDynamicRules({ removeRuleIds, addRules });
  return addRules.length;
}

// Shared feed decoding for the extension worker and a private application host.
// Only reviewed public feed endpoints are requested; visited URLs are never sent.
export const THREAT_FEED =
  "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/wildcard/tif.mini-onlydomains.txt";
export const REPUTATION_FEEDS = [
  {
    id: "threats",
    url: THREAT_FEED,
    source: "HaGeZi TIF Mini",
    homepage: "https://github.com/hagezi/dns-blocklists",
    notice: "hagezi-gpl-3.0.txt",
    license: "GPL-3.0",
    licenseUrl: "https://github.com/hagezi/dns-blocklists/blob/main/LICENSE",
    threats: ["MALWARE_OR_SCAM"],
  },
  {
    id: "cert-polska",
    url: "https://hole.cert.pl/domains/v2/domains.txt",
    source: "CERT Polska",
    homepage: "https://cert.pl/en/warning-list/",
    notice: "cert-polska-warning-list.txt",
    license: "CERT Polska Warning List terms",
    licenseUrl: "https://cert.pl/en/warning-list/",
    threats: ["SOCIAL_ENGINEERING"],
  },
];
/**
 * A timestamp that is a number and not in the future (5 minutes of clock skew).
 * Used to schedule refreshes and reject tampered caches.
 */
export const plausibleTime = (time, now = Date.now()) =>
  Number.isFinite(time) && time <= now + 300000;
export function parseThreatDomains(text, minimum = 1000) {
  const domains = new Set();
  let invalid = 0;
  for (const line of text.split(/\r?\n/)) {
    const host = line.trim().toLowerCase();
    if (!host || host.startsWith("#")) continue;
    if (
      host.length <= 253 &&
      host.includes(".") &&
      host
        .split(".")
        .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    )
      domains.add(host);
    else invalid++;
  }
  if (domains.size < minimum || invalid > domains.size / 100)
    throw Error("Invalid threat feed");
  return domains;
}
export async function readFeedBody(response, maximum = 24 * 1024 * 1024) {
  if (!response.ok) throw Error("Feed unavailable");
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let size = 0,
    text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maximum) throw Error("Feed too large");
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel();
  }
}
export async function downloadThreatFeed(
  feed,
  { fetchImpl = fetch, now = Date.now, minEntries = 1000 } = {},
) {
  const response = await fetchImpl(feed.url, {
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  const body = await readFeedBody(response);
  // publishedAt is provenance only. It may be NaN when the source gives no date.
  const publishedAt = Date.parse(
    feed.id === "threats"
      ? body.match(/^# Last modified: (.+)$/m)?.[1]
      : response.headers.get("last-modified"),
  );
  parseThreatDomains(body, minEntries);
  return { body, publishedAt, downloadedAt: now() };
}
