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
export const PHISHING_FEED =
  "https://phish.co.za/latest/phishing-domains-ACTIVE.txt";
export const THREAT_FEED =
  "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/wildcard/tif.mini-onlydomains.txt";
export const REPUTATION_FEEDS = [
  {
    id: "phishing",
    mirror: true,
    url: PHISHING_FEED,
    source: "Phishing.Database",
    homepage: "https://github.com/Phishing-Database/Phishing.Database",
    notice: "phishing-database.txt",
    license: "MIT",
    licenseUrl:
      "https://github.com/Phishing-Database/Phishing.Database/blob/master/LICENSE",
    threats: ["SOCIAL_ENGINEERING"],
  },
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
    id: "netapi",
    url: "https://netapi.com/api2/?method=compromised&dataset_type=url&sinkholes=0&format=jsonl",
    format: "confirmed-phishing-jsonl",
    source: "NetAPI",
    homepage: "https://netapi.com/compromised-urls/",
    notice: "netapi-cc-by-4.0.txt",
    license: "CC-BY-4.0",
    licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
    threats: ["SOCIAL_ENGINEERING"],
  },
];
/**
 * A timestamp that is a number and not in the future (5 minutes of clock skew).
 * Used only to schedule refreshes and reject tampered caches. Feed age never
 * makes a feed unusable: a loaded list counts at any age.
 */
export const plausibleTime = (time, now = Date.now()) =>
  Number.isFinite(time) && time <= now + 300000;
function plaintextDomain(line) {
  if (line.startsWith("#")) return null;
  const host = line.toLowerCase();
  return validHost(host) ? host : undefined;
}

function confirmedPhishingDomain(line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof entry?.domain !== "string") return undefined;
  const host = entry.domain.trim().toLowerCase();
  if (!validHost(host)) return undefined;
  switch (entry.threat_type) {
    case "cert-polska": return host;
    case "related-phishing":
    case "sinkhole-ns": return null;
    default: return undefined;
  }
}

export function parseThreatDomains(text, minimum = 1000, format = undefined) {
  if (format !== undefined && format !== "confirmed-phishing-jsonl")
    throw Error("Invalid threat feed format");
  const domainOf = format === undefined ? plaintextDomain : confirmedPhishingDomain;
  const domains = new Set();
  let invalid = 0;
  for (const line of text.split(/\r?\n/)) {
    const row = line.trim();
    if (!row) continue;
    const host = domainOf(row);
    if (host === undefined) invalid++;
    else if (host !== null) domains.add(host);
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
export const PHISHING_COMMIT_FEED =
  "https://github.com/Phishing-Database/Phishing.Database/commits/master/phishing-domains-ACTIVE.txt.atom";
/**
 * Latest commit of a GitHub commit Atom feed: its full SHA and its time
 * (provenance only; NaN when absent). Null when the first entry has no SHA.
 * Eliza Cloud's list ingestion uses the same rule.
 */
export function parseLatestCommitFeed(atom) {
  const entry = String(atom).match(/<entry>[\s\S]*?<\/entry>/)?.[0] ?? "";
  const sha = entry.match(/Grit::Commit\/([a-f0-9]{40})</)?.[1];
  if (!sha) return null;
  return {
    sha,
    publishedAt: Date.parse(entry.match(/<updated>([^<]+)<\/updated>/)?.[1]),
  };
}
export async function downloadThreatFeed(
  feed,
  {
    fetchImpl = fetch,
    now = Date.now,
    minEntries = 1000,
    userAgent = undefined,
  } = {},
) {
  let body, domains, publishedAt;
  try {
    const response = await fetchImpl(feed.url, {
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    });
    body = await readFeedBody(response);
    publishedAt = Date.parse(
      feed.id === "threats"
        ? body.match(/^# Last modified: (.+)$/m)?.[1]
        : response.headers.get("last-modified"),
    );
    // publishedAt is provenance only. It may be NaN when the source gives no date.
    domains = parseThreatDomains(body, minEntries, feed.format);
  } catch (error) {
    if (!feed.mirror) throw error;
    // The public commit feed names the latest commit without the
    // unauthenticated REST API, whose 60/hour limit is shared per IP.
    const response = await fetchImpl(PHISHING_COMMIT_FEED, {
      signal: AbortSignal.timeout(5000),
      redirect: "error",
      ...(userAgent ? { headers: { "User-Agent": userAgent } } : {}),
    });
    const latest = parseLatestCommitFeed(
      await readFeedBody(response, 512 * 1024),
    );
    if (!latest) throw Error("Invalid feed provenance");
    const { sha } = latest;
    publishedAt = latest.publishedAt;
    body = await readFeedBody(
      await fetchImpl(
        `https://raw.githubusercontent.com/Phishing-Database/Phishing.Database/${sha}/phishing-domains-ACTIVE.txt`,
        { signal: AbortSignal.timeout(15000), redirect: "error" },
      ),
    );
    domains = parseThreatDomains(body, minEntries, feed.format);
  }
  return { body, domains, publishedAt, downloadedAt: now() };
}
