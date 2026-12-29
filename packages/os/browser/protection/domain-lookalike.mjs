import punycode from "punycode/punycode.js";
import { parse } from "tldts";

const { toUnicode } = punycode;
const options = { allowPrivateDomains: true };
// Common Greek/Cyrillic/Latin visual substitutions. This is a suspicion signal,
// not a complete Unicode security implementation or a safety verdict.
const confusables = {
  0: "o",
  а: "a",
  ɑ: "a",
  α: "a",
  е: "e",
  ε: "e",
  о: "o",
  ο: "o",
  р: "p",
  ρ: "p",
  с: "c",
  ϲ: "c",
  х: "x",
  χ: "x",
  у: "y",
  ү: "y",
  і: "i",
  ι: "i",
  ӏ: "l",
  ⅼ: "l",
  ј: "j",
  ѕ: "s",
  ԁ: "d",
  ɡ: "g",
  ԛ: "q",
  ν: "v",
  κ: "k",
  м: "m",
  т: "t",
  в: "b",
};
const skeleton = (value) =>
  toUnicode(value)
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{Mark}/gu, "")
    .replace(/[\s\S]/gu, (c) => confusables[c] ?? c);
function oneEdit(a, b) {
  if (a === b) return false;
  const left = [...a],
    right = [...b];
  if (left.length === right.length) {
    const changed = left
      .map((c, i) => (c === right[i] ? -1 : i))
      .filter((i) => i >= 0);
    if (changed.length === 2) {
      const [i, j] = changed;
      if (j === i + 1 && left[i] === right[j] && left[j] === right[i])
        return true;
    }
  }
  if (Math.abs(left.length - right.length) > 1) return false;
  let i = 0,
    j = 0,
    n = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      i++;
      j++;
      continue;
    }
    if (++n > 1) return false;
    if (left.length <= right.length) j++;
    if (left.length >= right.length) i++;
  }
  return n + (left.length - i) + (right.length - j) === 1;
}
/** Local suspicion signal, not a safety verdict. Reference roots are host policy.
 * @param {string} address
 * @param {readonly string[]} knownSites Reviewed ASCII registrable reference domains.
 * @returns {{status:'lookalike',suggested:string,reason:'similar-domain'}|null}
 */
export function detectDomainLookalike(address, knownSites) {
  let host;
  try {
    host = new URL(address).hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return null;
  }
  const parsed = parse(host, options),
    domain = parsed.domain;
  const sites = knownSites
    .map((site) => site.trim().toLowerCase().replace(/\.+$/, ""))
    .filter(Boolean);
  if (!domain || sites.includes(domain)) return null;
  const normalizedHost = skeleton(host),
    normalized = skeleton(domain),
    brand = skeleton(parsed.domainWithoutSuffix ?? "");
  const match = sites.find((site) => {
    const official = parse(site, options),
      label = official.domainWithoutSuffix ?? "";
    return (
      `.${host}.`.includes(`.${site}.`) ||
      `.${normalizedHost}.`.includes(`.${site}.`) ||
      normalized === site ||
      (label.length >= 5 && (brand === label || oneEdit(brand, label)))
    );
  });
  return match
    ? {
        status: "lookalike",
        suggested: `https://${match}/`,
        reason: "similar-domain",
      }
    : null;
}
