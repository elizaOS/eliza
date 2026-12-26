import path from "node:path";

/**
 * A PATH value with only its absolute entries, or `value` itself when it has no relative one, or no absolute one to keep. `pnpm exec` puts
 * `./node_modules/.bin` first, and an empty entry is the working directory: a relative entry names another directory
 * in each directory a tool runs in, so the `node` a tool's launcher runs could not be told apart, and none of its runs
 * would be remembered (cache.ts, `shimNode`). pnpm puts the absolute `<root>/node_modules/.bin` there too, so no
 * program is lost.
 */
export function absoluteEntries(value: string | undefined, delimiter = path.delimiter, isAbsolute = path.isAbsolute): string | undefined {
  if (value === undefined) return undefined;
  const entries = value.split(delimiter);
  const keyOf = (entry: string): string => {
    let key = entry;
    while (key.length > 1 && (key.endsWith("/") || key.endsWith("/."))) key = key.endsWith("/.") ? key.slice(0, -2) : key.slice(0, -1);
    return key || "/";
  };
  const seen = new Set<string>();
  const absolute = entries.filter((entry) => {
    if (!isAbsolute(entry)) return false;
    const key = keyOf(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return absolute.length === 0 ? value : absolute.join(delimiter);
}
