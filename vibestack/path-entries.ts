import path from "node:path";

/** The entries of a PATH value: a double-quoted entry (the Windows spelling for a directory with a space or the delimiter in its name) is one entry, quotes kept. */
function entriesOf(value: string, delimiter: string): string[] {
  const entries: string[] = [];
  let entry = "";
  let quoted = false;
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    if (ch === delimiter && !quoted) {
      entries.push(entry);
      entry = "";
    } else {
      entry += ch;
    }
  }
  entries.push(entry);
  return entries;
}

const unquoted = (entry: string): string =>
  entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry;

/**
 * A PATH value with only its absolute entries, or `value` itself when it has no relative one, or no absolute one to keep. `pnpm exec` puts
 * `./node_modules/.bin` first, and an empty entry is the working directory: a relative entry names another directory
 * in each directory a tool runs in, so the `node` a tool's launcher runs could not be told apart, and none of its runs
 * would be remembered (cache.ts, `shimNode`). pnpm puts the absolute `<root>/node_modules/.bin` there too, so no
 * program is lost.
 */
export function absoluteEntries(value: string | undefined, delimiter = path.delimiter, isAbsolute = path.isAbsolute): string | undefined {
  if (value === undefined) return undefined;
  const entries = entriesOf(value, delimiter);
  const absolute = entries.filter((entry) => isAbsolute(unquoted(entry)));
  return absolute.length === entries.length || absolute.length === 0 ? value : absolute.join(delimiter);
}
