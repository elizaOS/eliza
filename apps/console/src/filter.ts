// spec/console/index.md, "Story: See each saved change reach my running agent"

/** Whether a report matches the typed filter, ignoring case across its name, tag, and detail. */
export function reportMatchesFilter(filter: string, ...fields: ReadonlyArray<string>): boolean {
  const needle = filter.trim().toLowerCase();
  if (needle === "") return true;
  return fields.some((field) => field.toLowerCase().includes(needle));
}
